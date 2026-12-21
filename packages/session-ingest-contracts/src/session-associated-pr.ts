import * as z from 'zod';

// Minimal WHATWG URL surface used by parseGitHubPrUrl. This package compiles
// without DOM/Node libs, and the runtimes that load it all provide URL.
declare const URL: new (input: string) => {
  readonly protocol: string;
  readonly hostname: string;
  readonly pathname: string;
};

export const PR_OBSERVATION_LIMIT = 200;
const id = z
  .union([z.number().int().nonnegative(), z.string().max(20).regex(/^\d+$/)])
  .transform(String);
const text = z.string().min(1).max(512);
const sha = z
  .string()
  .regex(/^[a-f\d]{40}$/i)
  .transform(value => value.toLowerCase());
const timestamp = z.iso.datetime({ offset: true });
export const prCheckOutcomeSchema = z.enum(['passed', 'failed', 'pending', 'skipped', 'unknown']);
export type PrCheckOutcome = z.infer<typeof prCheckOutcomeSchema>;
export const prCheckSchema = z.object({
  key: z.string().max(1050),
  id,
  attempt: z.number().int().positive(),
  at: timestamp.nullable(),
  phase: z.number().int().min(0).max(2),
  failed: z.boolean(),
  outcome: prCheckOutcomeSchema.optional(),
});
const threadSchema = z.object({
  rootId: id,
  threadId: text.nullable(),
  state: z.enum(['unresolved', 'resolved', 'unknown']),
});
const unavailableSchema = z.enum(['checks', 'statuses', 'reviews']);
export const prMergeabilitySchema = z.object({
  headSha: sha,
  baseSha: sha,
  baseRef: z.string().min(1).max(512),
  mergeable: z.boolean().nullable(),
  state: z.string().max(100).nullable(),
  observedAt: timestamp,
});
export type PrMergeability = z.infer<typeof prMergeabilitySchema>;
export const prObservationsSchema = z.object({
  version: z.literal(1),
  headSha: sha.nullable(),
  checks: z.array(prCheckSchema).max(PR_OBSERVATION_LIMIT),
  threads: z.array(threadSchema).max(PR_OBSERVATION_LIMIT),
  threadsObserved: z.boolean(),
  threadsUnknown: z.boolean(),
  checksTruncated: z.boolean(),
  threadsTruncated: z.boolean(),
  checksObserved: z.boolean().optional(),
  checksComplete: z.boolean().optional(),
  threadsComplete: z.boolean().optional(),
  unavailable: z.array(unavailableSchema).optional(),
  mergeability: prMergeabilitySchema.optional(),
});
export type PrObservations = z.infer<typeof prObservationsSchema>;
const summaryCheckSchema = z.object({
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative().optional(),
  pending: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  unknown: z.number().int().nonnegative().optional(),
  complete: z.boolean().optional(),
});
export const prObservationSummarySchema = z.object({
  checks: summaryCheckSchema.nullable(),
  unresolvedThreads: z.number().int().nonnegative().nullable(),
  truncated: z.boolean(),
  threadsComplete: z.boolean().optional(),
  mergeability: prMergeabilitySchema.nullable().optional(),
  unavailable: z.array(unavailableSchema).optional(),
});
export type PrObservationSummary = z.infer<typeof prObservationSummarySchema>;

export function resolvePrCheckOutcome(check: {
  failed: boolean;
  phase: number;
  outcome?: PrCheckOutcome | undefined;
}): PrCheckOutcome {
  if (check.outcome) return check.outcome;
  if (check.failed) return 'failed';
  return check.phase >= 2 ? 'unknown' : 'pending';
}

export function getPrObservationSummary(
  raw: unknown,
  currentHeadSha: string | null
): PrObservationSummary | null {
  const parsed = prObservationsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const state = parsed.data;
  const headMatches = state.headSha === currentHeadSha?.toLowerCase();
  const checksUnavailable =
    state.unavailable?.includes('checks') || state.unavailable?.includes('statuses');
  const reviewsUnavailable = state.unavailable?.includes('reviews');
  const checksObserved = headMatches && (state.checksObserved === true || state.checks.length > 0);
  let checks: PrObservationSummary['checks'] = null;
  if (checksObserved) {
    const counts = {
      total: state.checks.length,
      failed: 0,
      passed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
    };
    for (const check of state.checks) {
      const outcome = resolvePrCheckOutcome(check);
      if (outcome === 'failed') counts.failed += 1;
      else if (outcome === 'passed') counts.passed += 1;
      else if (outcome === 'pending') counts.pending += 1;
      else if (outcome === 'skipped') counts.skipped += 1;
      else counts.unknown += 1;
    }
    checks = {
      ...counts,
      complete: state.checksComplete === true && !state.checksTruncated && !checksUnavailable,
    };
  }
  const mergeability =
    state.mergeability === undefined
      ? undefined
      : state.mergeability.headSha === currentHeadSha?.toLowerCase()
        ? state.mergeability
        : null;
  if (checks === null && !state.threadsObserved && !mergeability && !state.unavailable?.length)
    return null;
  const unknownThreads =
    state.threadsUnknown || state.threads.some(thread => thread.state === 'unknown');
  const summary: PrObservationSummary = {
    checks,
    unresolvedThreads:
      state.threadsObserved && !unknownThreads
        ? state.threads.filter(thread => thread.state === 'unresolved').length
        : null,
    truncated:
      (headMatches && state.checksTruncated) ||
      state.threadsTruncated ||
      unknownThreads ||
      (state.unavailable?.length ?? 0) > 0,
  };
  if (state.threadsObserved)
    summary.threadsComplete =
      state.threadsComplete === true &&
      !unknownThreads &&
      !state.threadsTruncated &&
      !reviewsUnavailable;
  if (mergeability !== undefined) summary.mergeability = mergeability;
  if (state.unavailable && state.unavailable.length > 0) summary.unavailable = state.unavailable;
  return summary;
}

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
 * Shared wire schema and formatters for a session's associated PR, used by
 * the web session router, the Cloud Agent Worker and the client SDK.
 */
export const associatedPrSchema = z.object({
  url: z.string(),
  number: z.number(),
  state: z.string(),
  title: z.string().nullable(),
  headSha: z.string().nullable(),
  observations: prObservationSummarySchema.nullable(),
  lastSyncedAt: z.string(),
  reviewDecision: z.enum(['approved', 'changes_requested', 'review_required']).nullable(),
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

/**
 * Parse a GitHub pull-request URL into `{ owner, repo, number }`. Returns
 * `null` for non-GitHub hosts, URLs that do not resolve to
 * `owner/repo/pull/N`, and owner or repo values outside GitHub's name charset.
 * Accepts a trailing subpath (e.g. `/files`), query
 * string, and fragment, matching the mobile parser so a pasted PR URL is
 * never skipped during refresh. A PR URL has more than two path segments,
 * so `parseGitHubOwnerRepo` cannot parse it.
 */
export function parseGitHubPrUrl(
  url: string
): { owner: string; repo: string; number: number } | null {
  const sshMatch = url.match(/^git@([^:]+):(.+)$/);
  let host: string;
  let path: string;
  if (sshMatch) {
    const sshHost = sshMatch[1];
    const sshPath = sshMatch[2];
    if (!sshHost || !sshPath) {
      return null;
    }
    host = sshHost.toLowerCase();
    path = sshPath;
  } else {
    let parsed: { protocol: string; hostname: string; pathname: string };
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
      return null;
    }
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname.replace(/^\/+/, '');
  }

  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }

  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length < 4 || segments[2] !== 'pull') {
    return null;
  }
  const owner = segments[0];
  const repo = segments[1];
  const numberStr = segments[3];
  if (!owner || !repo || !numberStr) {
    return null;
  }
  const number = Number(numberStr);
  if (!isGitHubOwnerName(owner) || !isGitHubRepositoryName(repo)) {
    return null;
  }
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
  const rd = cache.pr_review_decision;
  const reviewDecision =
    rd === 'approved' || rd === 'changes_requested' || rd === 'review_required' ? rd : null;
  return {
    url: cache.pr_url,
    number: cache.pr_number,
    state: cache.pr_state,
    title: cache.pr_title,
    headSha: cache.pr_head_sha,
    observations: getPrObservationSummary(cache.pr_observations, cache.pr_head_sha),
    lastSyncedAt: normalizeCacheTimestamp
      ? new Date(cache.pr_last_synced_at).toISOString()
      : cache.pr_last_synced_at,
    reviewDecision,
    reviewDecisionPending: cache.review_decision_pending === true,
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
    lastSyncedAt: session.updated_at
      ? new Date(session.updated_at).toISOString()
      : new Date().toISOString(),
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
