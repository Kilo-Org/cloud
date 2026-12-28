import type {
  ControlPlaneCheckoutPhase,
  ControlPlaneReviewCheckoutDiagnostics,
  ControlPlaneReviewCheckoutFallbackOutcome,
} from '../../src/shared/control-plane-protocol.js';
import { GITHUB_PULL_REF_PATTERN, GITLAB_MR_REF_PATTERN } from '../../src/shared/git-branch.js';
import { redactSecrets } from './redact-output.js';
import { type ExecResult, type ProcessOptions, type ProcessOutputStream } from './utils.js';
import { type WrapperBootstrapError, workspaceBootstrapError } from './bootstrap-error.js';
import {
  gitFailureDetail,
  gitOperationError,
  isMissingRemoteRef,
  type GitRouteClass,
} from './git-errors.js';

const LONG_GIT_COMMAND_INACTIVITY_TIMEOUT_MS = 120_000;
const LONG_GIT_COMMAND_HARD_TIMEOUT_MS = 300_000;
const GIT_PROGRESS_PATTERN =
  /\b(Receiving objects|Resolving deltas|Updating files|Checking out files|Compressing objects):\s+(\d+)%/g;

// The probe reads local tree metadata only. It runs alongside the checkout and
// is never awaited on the checkout's critical path, so its bounded time cannot
// consume the shared clone budget or change the checkout result.
const REVIEW_METADATA_PROBE_TIMEOUT_MS = 10_000;
const REVIEW_TREE_COUNT_MAX_OUTPUT_BYTES = 1_024;
const REVIEW_GITATTRIBUTES_MAX_OUTPUT_BYTES = 64 * 1_024;
const REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES = 128;
const ROOT_GITATTRIBUTES = '.gitattributes';
const TREE_ENTRY_PATTERN = /^[0-7]{6} blob ([0-9a-f]{40}|[0-9a-f]{64})\t\.gitattributes\0$/;
const FULL_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const REVIEW_ALL_HEADS_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';
export const REVIEW_HISTORY_DEEPEN = 800;
export const REVIEW_HISTORY_STEPS = [`--deepen=${REVIEW_HISTORY_DEEPEN}`, '--unshallow'] as const;

type GitRunner = (args: string[], opts?: ProcessOptions) => Promise<ExecResult>;

/** A snapshot can be read even if the shared deadline wins before Git settles. */
export type ReviewCheckoutTimings = {
  reviewRefFetchMs: number;
  checkoutMs: number;
  checkoutPhase?: ControlPlaneCheckoutPhase;
  expectedHeadFallback?: ControlPlaneReviewCheckoutFallbackOutcome;
};

export type ReviewCheckoutSnapshot = () => {
  phase: 'review_ref_fetch' | 'checkout';
  timings: ReviewCheckoutTimings;
};

/** Probe fields, available only when the probe settled before the frame. */
export type ReviewCheckoutProbe = Pick<
  ControlPlaneReviewCheckoutDiagnostics,
  'treeEntryCount' | 'rootLfsRule'
>;

export type GitReviewRefOptions = {
  runGit: GitRunner;
  workspacePath: string;
  branchName: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  redact?: (text: string) => string;
  /**
   * Registers a synchronous reader before starting Git. Never paths, refs,
   * URLs or object IDs.
   */
  onReviewCheckout?: (snapshot: ReviewCheckoutSnapshot) => void;
  /**
   * Probe fields, called whenever the probe settles. The caller stores what is
   * available at frame time; it must never await the probe.
   */
  onReviewCheckoutProbe?: (probe: ReviewCheckoutProbe) => void;
  /** Diagnostic route class only; never the URL, host or token. */
  route?: GitRouteClass;
  /**
   * Exact pull-request head commit recorded for this review. Used only when the
   * pull ref fetch reports a missing remote ref and the commit is already local.
   */
  expectedHeadSha?: string;
  /**
   * True when the clone may have skipped non-default branch heads, so a missing
   * synthetic pull ref with an expected SHA fetches branch heads bloblessly
   * before failing with git_branch_missing.
   */
  singleBranchClone?: boolean;
  reviewBaseBranch?: string;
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

    // The phase is telemetry, not a UI update. Record it on every recognized
    // line, before the report throttle can suppress a later phase.
    const phase = checkoutPhaseOf(latest[1]);
    if (phase !== undefined) onPhase?.(phase);

    const progressText = `${latest[1]}: ${latest[2]}%`;
    if (progressText === lastReportedProgress) return;

    const now = Date.now();
    if (lastReportedAt !== 0 && now - lastReportedAt < 5_000) return;

    lastReportedProgress = progressText;
    lastReportedAt = now;
    onProgress?.(`${prefix} ${progressText}`);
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

function probeOptions(
  options: Pick<GitReviewRefOptions, 'workspacePath' | 'signal'>,
  maxOutputBytes: number
): ProcessOptions {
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
async function probeTreeEntryCount(
  options: GitReviewRefOptions,
  reviewRef: string
): Promise<number | undefined> {
  let count = 0;
  const result = await options.runGit(
    ['--no-lazy-fetch', 'ls-tree', '-r', '-z', '--format=%(objecttype)', reviewRef],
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
  options: GitReviewRefOptions,
  reviewRef: string
): Promise<'declared' | 'not_declared' | 'unknown'> {
  const entry = await options.runGit(
    ['--no-lazy-fetch', 'ls-tree', '-z', reviewRef, '--', ROOT_GITATTRIBUTES],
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
  return declaresLfsFilter(content.stdout) ? 'declared' : 'not_declared';
}

/**
 * Matches an exact `filter=lfs` attribute token on a rule line. Comments,
 * path patterns and other filter names such as `filter=lfs-custom` do not
 * declare LFS.
 */
function declaresLfsFilter(attributes: string): boolean {
  for (const line of attributes.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 2) continue;
    for (const token of tokens.slice(1)) {
      if (token.replace(/^"|"$/g, '') === 'filter=lfs') return true;
    }
  }
  return false;
}

async function probeReviewCheckout(
  options: GitReviewRefOptions,
  reviewRef: string
): Promise<Pick<ControlPlaneReviewCheckoutDiagnostics, 'treeEntryCount' | 'rootLfsRule'>> {
  const [treeEntryCount, rootLfsRule] = await Promise.all([
    probeTreeEntryCount(options, reviewRef).catch(() => undefined),
    probeRootLfsRule(options, reviewRef).catch(() => 'unknown' as const),
  ]);
  return {
    ...(treeEntryCount === undefined ? {} : { treeEntryCount }),
    rootLfsRule,
  };
}

function monotonicMs(): number {
  return performance.now();
}

function missingReviewRefError(
  fetchResult: ExecResult,
  redact: (text: string) => string
): WrapperBootstrapError {
  return workspaceBootstrapError(
    'git_branch_missing',
    'Requested repository branch was not found',
    gitFailureDetail(fetchResult, redact),
    false
  );
}

/**
 * Verifies the exact expected commit object already exists in the local clone.
 * The metadata-only check disables lazy fetching so it never turns into a
 * remote request or accepts an absent promisor object. The resolved object ID
 * must equal the supplied SHA, so a ref name that Git interprets from a
 * mismatched-width hex string cannot select another commit.
 */
export async function verifiedLocalReviewCommit(
  options: Pick<GitReviewRefOptions, 'workspacePath' | 'signal' | 'runGit'>,
  expectedHeadSha: string
): Promise<string | undefined> {
  if (!FULL_COMMIT_SHA_PATTERN.test(expectedHeadSha)) return undefined;
  try {
    const result = await options.runGit(
      ['--no-lazy-fetch', 'rev-parse', '--verify', '--quiet', `${expectedHeadSha}^{commit}`],
      probeOptions(options, REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES)
    );
    if (
      result.exitCode !== 0 ||
      result.terminationReason !== undefined ||
      result.stdoutTruncated === true ||
      result.stdout.trim() !== expectedHeadSha
    ) {
      return undefined;
    }
    return expectedHeadSha;
  } catch {
    return undefined;
  }
}

export function isSyntheticReviewRef(branchName: string): boolean {
  return GITHUB_PULL_REF_PATTERN.test(branchName) || GITLAB_MR_REF_PATTERN.test(branchName);
}

/** Older forks can predate the clone's shallow boundary. Keep the common path
 * local; only walk the full target history if a second bounded window misses. */
async function recoverReviewMergeBase(
  options: GitReviewRefOptions,
  baseBranch: string,
  checkoutTarget: string
): Promise<void> {
  const redact = options.redact ?? redactSecrets;
  const local = probeOptions(options, REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES);
  for (const depth of REVIEW_HISTORY_STEPS) {
    const common = await options.runGit(
      ['--no-lazy-fetch', 'merge-base', `refs/remotes/origin/${baseBranch}`, checkoutTarget],
      local
    );
    if (common.exitCode === 0) return;
    // Only exit 1 means no common ancestor. A command failure is not evidence
    // that more history is needed.
    if (common.terminationReason || common.exitCode !== 1) {
      throw gitOperationError(common, 'checkout', redact, options.route);
    }
    const shallow = await options.runGit(['rev-parse', '--is-shallow-repository'], local);
    if (shallow.exitCode !== 0) throw gitOperationError(shallow, 'checkout', redact, options.route);
    if (shallow.stdout.trim() !== 'true') return;

    // Inherit origin's negotiated filter and preserve both comparison tips:
    // FETCH_HEAD is the provider head; the tracking ref is the cloned base.
    const fetched = await options.runGit(
      [
        'fetch',
        '--progress',
        '--no-tags',
        '--no-write-fetch-head',
        '--refmap=',
        depth,
        'origin',
        `refs/heads/${baseBranch}`,
      ],
      longGitOptions(
        options.workspacePath,
        options.signal,
        options.onProgress,
        'Fetching review base history...'
      )
    );
    if (fetched.exitCode !== 0) {
      if (!fetched.terminationReason && isMissingRemoteRef(fetched)) return;
      throw gitOperationError(fetched, 'checkout', redact, options.route);
    }
  }
}

export async function checkoutSyntheticReviewRef(options: GitReviewRefOptions): Promise<void> {
  const redact = options.redact ?? redactSecrets;
  const fetchStartedAt = monotonicMs();
  let checkoutStartedAt: number | undefined = undefined;
  let finishedAt: number | undefined;
  let lastPhase: ControlPlaneCheckoutPhase | undefined;
  let expectedHeadFallback: ControlPlaneReviewCheckoutFallbackOutcome | undefined;
  options.onReviewCheckout?.(() => {
    const end = finishedAt ?? monotonicMs();
    return {
      phase: checkoutStartedAt === undefined ? 'review_ref_fetch' : 'checkout',
      timings: {
        reviewRefFetchMs: Math.max(0, Math.round((checkoutStartedAt ?? end) - fetchStartedAt)),
        checkoutMs:
          checkoutStartedAt === undefined ? 0 : Math.max(0, Math.round(end - checkoutStartedAt)),
        ...(lastPhase === undefined ? {} : { checkoutPhase: lastPhase }),
        ...(expectedHeadFallback === undefined ? {} : { expectedHeadFallback }),
      },
    };
  });
  const { reviewBaseBranch } = options;
  let verifiedBase: string | undefined;
  let narrow = options.singleBranchClone === true;
  const expandClone = async () => {
    const expanded = await options.runGit(
      [
        'fetch',
        '--progress',
        '--no-tags',
        '--filter=blob:none',
        'origin',
        REVIEW_ALL_HEADS_REFSPEC,
      ],
      longGitOptions(
        options.workspacePath,
        options.signal,
        options.onProgress,
        'Fetching branch heads for review fallback...'
      )
    );
    narrow = false;
    return expanded;
  };
  if (narrow && reviewBaseBranch) {
    // Even with --no-tags, clone --branch accepts a same-named tag if the
    // branch disappeared. Never treat that tag as the tracking branch.
    const baseRef = `refs/remotes/origin/${reviewBaseBranch}`;
    const base = await options.runGit(
      ['show-ref', '--verify', '--quiet', baseRef],
      probeOptions(options, REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES)
    );
    if (base.exitCode === 1) {
      // An unstamped default-branch fallback also lacks the target. Only
      // expand here if clone actually selected a same-named tag.
      const tag = await options.runGit(
        ['show-ref', '--verify', '--quiet', `refs/tags/${reviewBaseBranch}`],
        probeOptions(options, REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES)
      );
      if (tag.exitCode === 0) {
        const expanded = await expandClone();
        if (expanded.exitCode !== 0)
          throw gitOperationError(expanded, 'checkout', redact, options.route);
      } else if (tag.exitCode !== 1) {
        throw gitOperationError(tag, 'checkout', redact, options.route);
      }
    } else if (base.exitCode !== 0) {
      throw gitOperationError(base, 'checkout', redact, options.route);
    } else {
      // --single-branch --branch leaves origin/HEAD unset. Changes snapshots
      // and session.diff use this local alias for synthetic refs. Point it at
      // the only tracked branch, without fetching the remote default as well.
      const linked = await options.runGit(
        ['symbolic-ref', 'refs/remotes/origin/HEAD', baseRef],
        probeOptions(options, REVIEW_COMMIT_ID_MAX_OUTPUT_BYTES)
      );
      if (linked.exitCode !== 0) throw gitOperationError(linked, 'checkout', redact, options.route);
      verifiedBase = reviewBaseBranch;
    }
  }
  const fetchResult = await options.runGit(
    [
      'fetch',
      '--progress',
      ...(reviewBaseBranch ? ['--no-tags'] : []),
      'origin',
      options.branchName,
    ],
    longGitOptions(
      options.workspacePath,
      options.signal,
      options.onProgress,
      'Fetching review branch...'
    )
  );
  let checkoutTarget = 'FETCH_HEAD';
  if (fetchResult.exitCode !== 0) {
    if (fetchResult.terminationReason || !isMissingRemoteRef(fetchResult)) {
      finishedAt = monotonicMs();
      throw gitOperationError(fetchResult, 'checkout', redact, options.route);
    }
    const expectedHeadSha = options.expectedHeadSha;
    const fallbackApplies =
      GITHUB_PULL_REF_PATTERN.test(options.branchName) && expectedHeadSha !== undefined;
    let fallbackCommit = fallbackApplies
      ? await verifiedLocalReviewCommit(options, expectedHeadSha)
      : undefined;
    if (
      fallbackCommit === undefined &&
      fallbackApplies &&
      narrow &&
      FULL_COMMIT_SHA_PATTERN.test(expectedHeadSha)
    ) {
      // A normal clone could also verify commits reachable only from another
      // advertised branch. Restore that set, never request an arbitrary SHA.
      const fallbackFetch = await expandClone();
      if (fallbackFetch.terminationReason)
        throw gitOperationError(fallbackFetch, 'checkout', redact, options.route);
      if (fallbackFetch.exitCode === 0) {
        fallbackCommit = await verifiedLocalReviewCommit(options, expectedHeadSha);
      }
    }
    if (fallbackCommit === undefined) {
      finishedAt = monotonicMs();
      if (fallbackApplies) expectedHeadFallback = 'verification_failed';
      throw missingReviewRefError(fetchResult, redact);
    }
    checkoutTarget = fallbackCommit;
    expectedHeadFallback = 'used';
  }

  if (verifiedBase) await recoverReviewMergeBase(options, verifiedBase, checkoutTarget);

  // Start the probe beside the checkout and never await it. The checkout begins
  // immediately and its result and timeout classification do not depend on it.
  if (options.onReviewCheckoutProbe !== undefined) {
    void probeReviewCheckout(options, checkoutTarget)
      .catch(() => ({ rootLfsRule: 'unknown' as const }))
      .then(probeResult => {
        options.onReviewCheckoutProbe?.(probeResult);
      });
  }
  checkoutStartedAt = monotonicMs();
  const checkoutResult = await options.runGit(
    ['checkout', '--progress', '-B', options.branchName, checkoutTarget],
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
  finishedAt = monotonicMs();
  if (checkoutResult.exitCode !== 0) {
    throw gitOperationError(checkoutResult, 'checkout', redact, options.route);
  }
}
