import * as z from 'zod';
import {
  cloudAgentWorktreeIdSchema,
  hostedWorkspacePullRequestRefreshStatusSchema,
} from '@kilocode/session-ingest-contracts';
import {
  getPrObservationSummary,
  prObservationSummarySchema,
  prUnavailableReasonSchema,
  type PrObservationSummary,
} from './pr-observations';

/** GitHub owner (user or organization) names: alphanumerics and hyphens. */
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9-]+$/;

/** GitHub repository names: alphanumerics, hyphens, underscores and dots. */
export const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+$/;

export function isGitHubOwnerName(value: string): boolean {
  return GITHUB_OWNER_PATTERN.test(value);
}

export function isGitHubRepositoryName(value: string): boolean {
  return GITHUB_REPOSITORY_PATTERN.test(value);
}

/**
 * Canonical pull request states stored by the cache and shown by the web UI.
 * `unknown` is the sentinel for a pending link or a missing stored state;
 * unrecognized legacy values normalize to `closed` so they never masquerade as
 * a pending open link.
 */
export const PULL_REQUEST_STATES = ['open', 'draft', 'merged', 'closed'] as const;
export type PullRequestState = (typeof PULL_REQUEST_STATES)[number];
export const PULL_REQUEST_SUMMARY_STATES = [...PULL_REQUEST_STATES, 'unknown'] as const;
export type PullRequestSummaryState = (typeof PULL_REQUEST_SUMMARY_STATES)[number];

export const REVIEW_DECISIONS = ['approved', 'changes_requested', 'review_required'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const pullRequestSummaryStateSchema = z.enum(PULL_REQUEST_SUMMARY_STATES);
export const reviewDecisionSchema = z.enum(REVIEW_DECISIONS);
export const WORKSPACE_REVIEW_DECISIONS = ['none', ...REVIEW_DECISIONS] as const;
export const workspaceReviewDecisionSchema = z.enum(WORKSPACE_REVIEW_DECISIONS);

const PULL_REQUEST_SUMMARY_STATE_SET: ReadonlySet<string> = new Set(PULL_REQUEST_SUMMARY_STATES);
const REVIEW_DECISION_SET: ReadonlySet<string> = new Set(REVIEW_DECISIONS);

/**
 * Normalize a stored PR state to one of the canonical states or `unknown`.
 * Missing values stay `unknown`; unrecognized stored strings collapse to
 * `closed`, matching how the badge and glanceable card treated legacy values.
 */
export function normalizePullRequestState(
  value: string | null | undefined
): PullRequestSummaryState {
  if (value === null || value === undefined) return 'unknown';
  return PULL_REQUEST_SUMMARY_STATE_SET.has(value) ? (value as PullRequestSummaryState) : 'closed';
}

/** Normalize a stored review decision, rejecting null and unrecognized values. */
export function normalizeReviewDecision(value: string | null | undefined): ReviewDecision | null {
  return value !== null && value !== undefined && REVIEW_DECISION_SET.has(value)
    ? (value as ReviewDecision)
    : null;
}

/** Map GitHub GraphQL's upper-case review decision to the canonical enum. */
export function normalizeGitHubReviewDecision(
  value: string | null | undefined
): ReviewDecision | null {
  switch (value) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'review_required';
    default:
      return null;
  }
}

const PR_HEAD_SHA_PATTERN = /^[a-f\d]{40}$/i;

/**
 * Validate a stored PR head SHA. Malformed values are treated as absent so
 * observations and summaries never claim a head they cannot identify.
 */
export function normalizePrHeadSha(value: string | null | undefined): string | null {
  return typeof value === 'string' && PR_HEAD_SHA_PATTERN.test(value) ? value : null;
}

/** Parse a stored PR timestamp to UTC ISO, or null when it cannot be parsed. */
function parsePrCacheTimestamp(value: string): string | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Normalize a stored PR timestamp to UTC ISO. Unparseable values fall back to
 * the Unix epoch so strict ISO consumers never receive the raw invalid string,
 * while refresh logic still treats the value as stale.
 */
export function normalizePrCacheTimestamp(value: string): string {
  return parsePrCacheTimestamp(value) ?? new Date(0).toISOString();
}

/** Normalize the stored review decision and its pending flag together. */
export function normalizePrCacheReview(row: {
  pr_review_decision: string | null | undefined;
  review_decision_pending: boolean | null | undefined;
}): { decision: ReviewDecision | null; pending: boolean } {
  return {
    decision: normalizeReviewDecision(row.pr_review_decision),
    pending: row.review_decision_pending === true,
  };
}

/** Summarize stored observations against the validated current head SHA. */
export function summarizePrCacheObservations(
  observations: unknown,
  headSha: string | null | undefined
): PrObservationSummary | null {
  return getPrObservationSummary(observations, normalizePrHeadSha(headSha));
}

const workspacePullRequestCountSchema = z.number().int().nonnegative();

export const workspacePullRequestChecksSchema = z
  .object({
    total: workspacePullRequestCountSchema,
    passed: workspacePullRequestCountSchema,
    failed: workspacePullRequestCountSchema,
    pending: workspacePullRequestCountSchema,
    skipped: workspacePullRequestCountSchema,
    unknown: workspacePullRequestCountSchema,
    complete: z.boolean(),
    available: z.boolean(),
  })
  .strict();

export const workspacePullRequestSummarySchema = z
  .object({
    url: z.string().min(1).max(2048),
    number: z.number().int().positive(),
    state: pullRequestSummaryStateSchema,
    title: z.string().max(1024).nullable(),
    headSha: z.string().regex(PR_HEAD_SHA_PATTERN).nullable(),
    lastSyncedAt: z.string().min(1),
    review: z
      .object({
        decision: workspaceReviewDecisionSchema.nullable(),
        available: z.boolean(),
        pending: z.boolean(),
      })
      .strict(),
    checks: workspacePullRequestChecksSchema,
    conversations: z
      .object({
        unresolved: workspacePullRequestCountSchema.nullable(),
        complete: z.boolean(),
      })
      .strict(),
    mergeability: z
      .object({
        mergeable: z.boolean().nullable(),
        state: z.string().max(100).nullable(),
        complete: z.boolean(),
      })
      .strict(),
    partial: z.boolean(),
    unavailable: z.array(prUnavailableReasonSchema),
  })
  .strict();

export type WorkspacePullRequestSummary = z.infer<typeof workspacePullRequestSummarySchema>;

export const refreshHostedWorkspacePullRequestOutputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    pullRequest: workspacePullRequestSummarySchema.nullable(),
    refresh: z
      .object({
        status: hostedWorkspacePullRequestRefreshStatusSchema,
        retryAt: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

/**
 * Shared wire schema and formatters for a session's associated PR, used by
 * the web session router, the Cloud Agent Worker and the client SDK.
 */
export const associatedPrSchema = z.object({
  url: z.string(),
  number: z.number(),
  state: z.string().transform(normalizePullRequestState),
  title: z.string().nullable(),
  headSha: z.string().nullable(),
  observations: prObservationSummarySchema.nullable(),
  lastSyncedAt: z.string(),
  reviewDecision: z.string().nullable().transform(normalizeReviewDecision),
  // True when this PR's review decision has not landed yet: either the webhook
  // flagged the cache row for an async fetch, or the row is a pending partial
  // built without a cache row (true by default). Clients can poll the list
  // endpoint while any row reports pending=true to surface review-decision
  // badges shortly after they become available.
  reviewDecisionPending: z.boolean(),
  // Host platform of the linked PR (e.g. 'github'). Always present when an
  // associatedPr is returned.
  platform: z.string(),
  baseRef: z.string().nullable(),
  stackNumber: z.number().nullable(),
  stackPosition: z.number().nullable(),
  stackSize: z.number().nullable(),
});
export type AssociatedPr = z.infer<typeof associatedPrSchema>;

/**
 * Backward-compatible shape for older Worker and SDK payloads: the fields added
 * after the original contract are optional, and the platform was not always
 * reported. Web responses always satisfy the required shape above.
 */
export const associatedPrBackwardCompatSchema = associatedPrSchema.extend({
  platform: associatedPrSchema.shape.platform.optional(),
  observations: associatedPrSchema.shape.observations.optional(),
  baseRef: associatedPrSchema.shape.baseRef.optional(),
  stackNumber: associatedPrSchema.shape.stackNumber.optional(),
  stackPosition: associatedPrSchema.shape.stackPosition.optional(),
  stackSize: associatedPrSchema.shape.stackSize.optional(),
});
export type AssociatedPrBackwardCompat = z.infer<typeof associatedPrBackwardCompatSchema>;

export type AssociatedPrRow = {
  pr_url: string | null;
  pr_number: number | null;
  pr_state: string | null;
  pr_title: string | null;
  pr_head_sha: string | null;
  pr_observations?: unknown;
  pr_last_synced_at: string | null;
  pr_review_decision: string | null;
  review_decision_pending: boolean | null;
  pr_base_ref?: string | null;
  stack_number?: number | null;
  stack_position?: number | null;
  stack_size?: number | null;
  /**
   * True when the row is the PR of the session's Cloud Agent workspace (a PR
   * on the workspace's repository and branch) rather than the session's own
   * reported link.
   */
  pr_from_workspace?: boolean | null;
};

/**
 * The session's stored PR link (cli_sessions_v2.platform / pr_url / pr_number)
 * plus its updated_at and verified-at, used for the pending-partial
 * lastSyncedAt and to gate the live cache fields.
 */
export type SessionPrFields = {
  platform: string | null;
  pr_url: string | null;
  pr_number: number | null;
  updated_at: string | null;
  /**
   * `cli_sessions_v2.git_url`. A pending link is only surfaced when it names
   * this repository; an unparseable or mismatched link is no evidence.
   */
  git_url: string | null;
  /**
   * `cli_sessions_v2.pr_link_verified_at`. Non-null lets the read path serve
   * the matching cache row's live fields; null means the link has not been
   * verified against GitHub and must not be shown.
   */
  pr_link_verified_at: string | null;
};

const GITHUB_PR_SSH_SCP_URL_PATTERN = /^git@([^:/\s]+):(.+)$/i;
const GITHUB_PR_URL_PATTERN = /^(https?|ssh):\/\/([^/?#\s]+)([^?#\s]*)(?:[?#]\S*)?$/i;
const GITHUB_PR_NUMBER_PATTERN = /^\d+$/;

/** Extract the lower-cased host from a `[user@]host[:port]` authority. */
function githubPrUrlHost(authority: string): string | null {
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const match = /^([^:]+)(?::\d*)?$/.exec(hostPort);
  return match?.[1]?.toLowerCase() ?? null;
}

/**
 * Parse a GitHub pull-request URL into `{ owner, repo, number }`. Returns
 * `null` for non-GitHub hosts, URLs that do not resolve to
 * `owner/repo/pull/N`, and owner or repo values outside GitHub's name charset.
 * Accepts HTTP(S) and SSH (`git@host:path` and `ssh://[user@]host[:port]/path`)
 * URLs plus a trailing subpath (e.g. `/files`), query string, and fragment,
 * without relying on `new URL` so the parser stays Hermes-safe. A PR URL has
 * more than two path segments, so `parseGitHubOwnerRepo` cannot parse it.
 */
export function parseGitHubPrUrl(
  url: string
): { owner: string; repo: string; number: number } | null {
  const candidate = url.trim();
  if (candidate.length === 0 || /\s/.test(candidate)) {
    return null;
  }

  let host: string | null = null;
  let rawPath = '';
  const scpMatch = GITHUB_PR_SSH_SCP_URL_PATTERN.exec(candidate);
  if (scpMatch) {
    host = scpMatch[1]?.toLowerCase() ?? null;
    rawPath = scpMatch[2] ?? '';
  } else {
    const urlMatch = GITHUB_PR_URL_PATTERN.exec(candidate);
    if (!urlMatch) {
      return null;
    }
    host = githubPrUrlHost(urlMatch[2] ?? '');
    rawPath = urlMatch[3] ?? '';
  }

  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }

  const path = rawPath.replace(/[?#].*$/, '');
  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length < 4 || segments[2] !== 'pull') {
    return null;
  }
  const owner = segments[0];
  const repo = segments[1];
  const numberStr = segments[3];
  if (
    !owner ||
    !repo ||
    !numberStr ||
    !isGitHubOwnerName(owner) ||
    !isGitHubRepositoryName(repo) ||
    repo === '.' ||
    repo === '..' ||
    !GITHUB_PR_NUMBER_PATTERN.test(numberStr)
  ) {
    return null;
  }
  const number = Number.parseInt(numberStr, 10);
  if (!Number.isInteger(number) || number <= 0) {
    return null;
  }
  return { owner, repo, number };
}

/**
 * Format a cache row into the associatedPr shape. Returns null when the cache
 * row has no PR. `platform` is supplied by the caller.
 */
function formatCacheRow(
  cache: AssociatedPrRow,
  platform: string,
  normalizeCacheTimestamp: boolean
): AssociatedPr | null {
  if (
    cache.pr_url === null ||
    cache.pr_number === null ||
    cache.pr_state === null ||
    cache.pr_last_synced_at === null
  ) {
    return null;
  }
  const lastSyncedAt = normalizeCacheTimestamp
    ? parsePrCacheTimestamp(cache.pr_last_synced_at)
    : cache.pr_last_synced_at;
  if (lastSyncedAt === null) {
    return null;
  }
  const review = normalizePrCacheReview(cache);
  return {
    url: cache.pr_url,
    number: cache.pr_number,
    state: normalizePullRequestState(cache.pr_state),
    title: cache.pr_title,
    headSha: cache.pr_head_sha,
    observations: summarizePrCacheObservations(cache.pr_observations, cache.pr_head_sha),
    lastSyncedAt,
    reviewDecision: review.decision,
    reviewDecisionPending: review.pending,
    platform,
    baseRef: cache.pr_base_ref ?? null,
    stackNumber: cache.stack_number ?? null,
    stackPosition: cache.stack_position ?? null,
    stackSize: cache.stack_size ?? null,
  };
}

/**
 * Build the pending partial for a session whose own stored link is verified but
 * whose per-PR cache row is missing or names a different PR. Carries only the
 * session's own link fields; never another PR's cache fields.
 */
function pendingPartialFromSession(
  session: SessionPrFields,
  reviewDecisionPending: boolean
): AssociatedPr | null {
  if (session.pr_url === null) {
    return null;
  }
  const url = session.pr_url;
  const parsed = parseGitHubPrUrl(url);
  return {
    url,
    number: session.pr_number ?? parsed?.number ?? 0,
    state: 'unknown',
    title: null,
    headSha: null,
    observations: null,
    lastSyncedAt:
      (session.updated_at ? parsePrCacheTimestamp(session.updated_at) : null) ??
      new Date().toISOString(),
    reviewDecision: null,
    reviewDecisionPending,
    platform: session.platform ?? 'github',
    baseRef: null,
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
  };
}

/**
 * Compare two PR URLs as the same pull request, ignoring trailing subpath,
 * query, fragment, and trailing slash. A stored link like
 * `.../pull/7/files` names the same PR as the canonical cache URL
 * `.../pull/7`.
 */
export function samePullRequest(sessionUrl: string, cacheUrl: string): boolean {
  if (sessionUrl === cacheUrl) return true;
  const s = parseGitHubPrUrl(sessionUrl);
  const c = parseGitHubPrUrl(cacheUrl);
  return (
    s !== null &&
    c !== null &&
    s.owner.toLowerCase() === c.owner.toLowerCase() &&
    s.repo.toLowerCase() === c.repo.toLowerCase() &&
    s.number === c.number
  );
}

/**
 * Format the associated PR for a session. The link must be the session's own
 * stored link and it must have passed GitHub verification; otherwise no PR is
 * shown.
 *
 *   1. Verified session link matches the cache PR → live cache fields.
 *   2. Verified session link, cache missing or for a different PR → pending
 *      partial (the session's own URL/number, state `unknown`, never the other
 *      PR's cache fields).
 *   3. No stored link, or a stored link GitHub has not verified
 *      (`pr_link_verified_at` NULL) → `null`. An unverified link is a guess, so
 *      it is never surfaced as a badge or an Open-on-GitHub link; a wrong link
 *      is worse than no link.
 *
 * The one exception is a Cloud Agent workspace's PR (`pr_from_workspace`): a
 * PR on the branch the workspace has checked out belongs to every chat in it,
 * so it is shown without a link of the chat's own. Outside workspaces there is
 * no branch-name fallback: a session with no stored link shows no PR, however
 * fresh the cache row for its branch happens to be.
 */
export function formatAssociatedPr(
  session: SessionPrFields,
  cache: AssociatedPrRow,
  opts?: { partialReviewDecisionPending?: boolean; normalizeCacheTimestamp?: boolean }
): AssociatedPr | null {
  const normalizeCacheTimestamp = opts?.normalizeCacheTimestamp === true;
  if (cache.pr_from_workspace === true) {
    return formatCacheRow(cache, 'github', normalizeCacheTimestamp);
  }
  if (session.pr_url === null || session.pr_link_verified_at === null) {
    return null;
  }
  if (cache.pr_url !== null && samePullRequest(session.pr_url, cache.pr_url)) {
    return formatCacheRow(cache, session.platform ?? 'github', normalizeCacheTimestamp);
  }
  return pendingPartialFromSession(session, opts?.partialReviewDecisionPending ?? true);
}
