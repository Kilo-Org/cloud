import type {
  ControlPlaneCheckoutPhase,
  ControlPlaneReviewCheckoutDiagnostics,
} from '../../src/shared/control-plane-protocol.js';
import { redactSecrets } from './redact-output.js';
import { type ExecResult, type ProcessOptions, type ProcessOutputStream } from './utils.js';
import { WrapperBootstrapError, workspaceBootstrapError } from './bootstrap-error.js';
import { gitFailureDetail, gitOperationError, type GitRouteClass } from './git-errors.js';

const LONG_GIT_COMMAND_INACTIVITY_TIMEOUT_MS = 120_000;
const LONG_GIT_COMMAND_HARD_TIMEOUT_MS = 300_000;
const GIT_PROGRESS_PATTERN =
  /\b(Receiving objects|Resolving deltas|Updating files|Checking out files|Compressing objects):\s+(\d+)%/g;

// The probe reads local tree metadata only. It stays inside the shared clone
// budget and never fetches a blob.
const REVIEW_METADATA_PROBE_TIMEOUT_MS = 10_000;
const REVIEW_TREE_COUNT_MAX_OUTPUT_BYTES = 1_024;
const REVIEW_GITATTRIBUTES_MAX_OUTPUT_BYTES = 64 * 1_024;
const ROOT_GITATTRIBUTES = '.gitattributes';
const LFS_FILTER_RULE = /\bfilter=lfs\b/;
const TREE_ENTRY_PATTERN = /^[0-7]{6} blob ([0-9a-f]{40}|[0-9a-f]{64})\t\.gitattributes\0$/;

const GITHUB_PULL_REF_PATTERN = /^refs\/pull\/\d+\/head$/;
const GITLAB_MR_REF_PATTERN = /^refs\/merge-requests\/\d+\/head$/;
const MISSING_REMOTE_REF_PATTERN =
  /(?:couldn['’]t|could not|cannot|can't|unable to) find remote ref|remote ref .*?(?:not found|does not exist)/i;

type GitRunner = (args: string[], opts?: ProcessOptions) => Promise<ExecResult>;

export type GitReviewRefOptions = {
  runGit: GitRunner;
  workspacePath: string;
  branchName: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  redact?: (text: string) => string;
  /**
   * Fresh synthetic review checkout diagnostics, collected on success and on a
   * checkout timeout only. Never paths, refs, URLs or object IDs.
   */
  onReviewCheckout?: (diagnostics: ControlPlaneReviewCheckoutDiagnostics) => void;
  /** Diagnostic route class only; never the URL, host or token. */
  route?: GitRouteClass;
};

function checkoutPhaseOf(label: string): ControlPlaneCheckoutPhase | undefined {
  switch (label) {
    case 'Receiving objects':
      return 'receiving_objects';
    case 'Resolving deltas':
      return 'resolving_deltas';
    case 'Updating files':
      return 'updating_files';
    case 'Checking out files':
      return 'checking_out_files';
    case 'Compressing objects':
      return 'compressing_objects';
    default:
      return undefined;
  }
}

function gitProgressReporter(
  onProgress: ((message: string) => void) | undefined,
  prefix: string,
  onPhase?: (phase: ControlPlaneCheckoutPhase) => void
): (stream: ProcessOutputStream, output: string) => void {
  let bufferedOutput = '';
  let lastReportedProgress = '';
  let lastReportedAt = 0;

  return (_stream, output) => {
    bufferedOutput = (bufferedOutput + output).slice(-1_024);
    const latest = [...bufferedOutput.matchAll(GIT_PROGRESS_PATTERN)].at(-1);
    if (!latest) return;

    const progressText = `${latest[1]}: ${latest[2]}%`;
    if (progressText === lastReportedProgress) return;

    const now = Date.now();
    if (lastReportedAt !== 0 && now - lastReportedAt < 5_000) return;

    lastReportedProgress = progressText;
    lastReportedAt = now;
    onProgress?.(`${prefix} ${progressText}`);
    const phase = checkoutPhaseOf(latest[1]);
    if (phase !== undefined) onPhase?.(phase);
  };
}

function longGitOptions(
  workspacePath: string,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined,
  prefix: string
): ProcessOptions {
  return {
    cwd: workspacePath,
    inactivityTimeoutMs: LONG_GIT_COMMAND_INACTIVITY_TIMEOUT_MS,
    hardTimeoutMs: LONG_GIT_COMMAND_HARD_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
    onOutput: gitProgressReporter(onProgress, prefix),
  };
}

/**
 * A review checkout materializes the working tree of a blobless clone. Git
 * downloads the missing blobs through a promisor fetch that prints transfer
 * progress only when attached to a terminal, so under the wrapper's pipe the
 * command stays silent for the whole download: silence is not a health signal
 * here. Only the wall-clock bound applies. It stays below the shared
 * clone/checkout budget, so a stuck checkout reports its own subtype unless
 * earlier clone or fetch work has already used enough of that budget for it to
 * expire first.
 */
function reviewCheckoutOptions(
  workspacePath: string,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined,
  prefix: string,
  onPhase: (phase: ControlPlaneCheckoutPhase) => void
): ProcessOptions {
  return {
    cwd: workspacePath,
    hardTimeoutMs: LONG_GIT_COMMAND_HARD_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
    onOutput: gitProgressReporter(onProgress, prefix, onPhase),
  };
}

function probeOptions(options: GitReviewRefOptions, maxOutputBytes: number): ProcessOptions {
  return {
    cwd: options.workspacePath,
    timeoutMs: REVIEW_METADATA_PROBE_TIMEOUT_MS,
    maxOutputBytes,
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * Counts the review tree's entries from trees that are already local. The
 * object type is the only field read; `-l` would ask for blob sizes and is
 * intentionally not used. Records are counted as they stream, so the captured
 * output stays small.
 */
async function probeTreeEntryCount(options: GitReviewRefOptions): Promise<number | undefined> {
  let count = 0;
  const result = await options.runGit(
    ['--no-lazy-fetch', 'ls-tree', '-r', '-z', '--format=%(objecttype)', 'FETCH_HEAD'],
    {
      ...probeOptions(options, REVIEW_TREE_COUNT_MAX_OUTPUT_BYTES),
      onOutput: (_stream, output) => {
        for (const character of output) if (character === '\0') count += 1;
      },
    }
  );
  if (result.exitCode !== 0 || result.terminationReason !== undefined) return undefined;
  return count;
}

/**
 * Reads only a root `.gitattributes` blob that is already local. The blobless
 * clone and its review fetch do not download file blobs, so a missing blob is
 * `unknown`, never a reason to fetch one. A root-only result does not rule out
 * nested `.gitattributes` files; those are not inspected.
 */
async function probeRootLfsRule(
  options: GitReviewRefOptions
): Promise<'declared' | 'not_declared' | 'unknown'> {
  const entry = await options.runGit(
    ['--no-lazy-fetch', 'ls-tree', '-z', 'FETCH_HEAD', '--', ROOT_GITATTRIBUTES],
    probeOptions(options, REVIEW_GITATTRIBUTES_MAX_OUTPUT_BYTES)
  );
  if (entry.exitCode !== 0 || entry.terminationReason !== undefined) return 'unknown';
  if (entry.stdout === '') return 'not_declared';
  const match = TREE_ENTRY_PATTERN.exec(entry.stdout);
  if (match === null) return 'unknown';

  const content = await options.runGit(
    ['--no-lazy-fetch', 'cat-file', 'blob', match[1]],
    probeOptions(options, REVIEW_GITATTRIBUTES_MAX_OUTPUT_BYTES)
  );
  if (
    content.exitCode !== 0 ||
    content.terminationReason !== undefined ||
    content.stdoutTruncated === true
  ) {
    return 'unknown';
  }
  return LFS_FILTER_RULE.test(content.stdout) ? 'declared' : 'not_declared';
}

async function probeReviewCheckout(
  options: GitReviewRefOptions
): Promise<Pick<ControlPlaneReviewCheckoutDiagnostics, 'treeEntryCount' | 'rootLfsRule'>> {
  const [treeEntryCount, rootLfsRule] = await Promise.all([
    probeTreeEntryCount(options).catch(() => undefined),
    probeRootLfsRule(options).catch(() => 'unknown' as const),
  ]);
  return {
    ...(treeEntryCount === undefined ? {} : { treeEntryCount }),
    rootLfsRule,
  };
}

function isMissingRemoteRef(result: ExecResult): boolean {
  return MISSING_REMOTE_REF_PATTERN.test(result.stderr);
}

export function isSyntheticReviewRef(branchName: string): boolean {
  return GITHUB_PULL_REF_PATTERN.test(branchName) || GITLAB_MR_REF_PATTERN.test(branchName);
}

export async function checkoutSyntheticReviewRef(options: GitReviewRefOptions): Promise<void> {
  const redact = options.redact ?? redactSecrets;
  const fetchStartedAt = Date.now();
  const fetchResult = await options.runGit(
    ['fetch', '--progress', 'origin', options.branchName],
    longGitOptions(
      options.workspacePath,
      options.signal,
      options.onProgress,
      'Fetching review branch...'
    )
  );
  const reviewRefFetchMs = Date.now() - fetchStartedAt;
  if (fetchResult.exitCode !== 0) {
    if (isMissingRemoteRef(fetchResult)) {
      throw workspaceBootstrapError(
        'git_branch_missing',
        'Requested repository branch was not found',
        gitFailureDetail(fetchResult, redact),
        false
      );
    }
    throw gitOperationError(fetchResult, 'checkout', redact, options.route);
  }

  const probe =
    options.onReviewCheckout === undefined ? undefined : await probeReviewCheckout(options);
  let lastPhase: ControlPlaneCheckoutPhase | undefined;
  const checkoutStartedAt = Date.now();
  const checkoutResult = await options.runGit(
    ['checkout', '--progress', '-B', options.branchName, 'FETCH_HEAD'],
    reviewCheckoutOptions(
      options.workspacePath,
      options.signal,
      options.onProgress,
      'Checking out review branch...',
      phase => {
        lastPhase = phase;
      }
    )
  );
  const diagnostics: ControlPlaneReviewCheckoutDiagnostics | undefined =
    probe === undefined
      ? undefined
      : {
          ...probe,
          reviewRefFetchMs,
          checkoutMs: Date.now() - checkoutStartedAt,
          ...(lastPhase === undefined ? {} : { checkoutPhase: lastPhase }),
        };
  if (checkoutResult.exitCode !== 0) {
    const failure = gitOperationError(checkoutResult, 'checkout', redact, options.route);
    if (
      diagnostics !== undefined &&
      failure instanceof WrapperBootstrapError &&
      failure.subtype === 'git_checkout_timeout'
    ) {
      options.onReviewCheckout?.(diagnostics);
    }
    throw failure;
  }
  if (diagnostics !== undefined) options.onReviewCheckout?.(diagnostics);
}
