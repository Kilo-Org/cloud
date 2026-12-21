import type { PrObservationSummary } from '@/lib/integrations/platforms/github/pr-observations';
import {
  normalizePullRequestState,
  type PullRequestState,
  type PullRequestSummaryState,
  type ReviewDecision,
} from '@kilocode/app-shared/cloud-agent';

export type { ReviewDecision };

export type AssociatedPr = {
  url: string;
  number: number;
  state: PullRequestSummaryState;
  title: string | null;
  headSha: string | null;
  observations: PrObservationSummary | null;
  lastSyncedAt: string;
  reviewDecision: ReviewDecision | null;
  // Server is currently fetching the review decision for this PR. The list
  // hook polls while any row is pending so the badge updates without a manual
  // refresh.
  reviewDecisionPending: boolean;
  // Host platform of the linked PR (e.g. 'github'). Always present when an
  // associatedPr is returned.
  platform: string;
  /** Target branch of the pull request, from the PR cache. */
  baseRef?: string | null;
  /** GitHub stack metadata; null when the PR is not in a stack. */
  stackNumber?: number | null;
  stackPosition?: number | null;
  stackSize?: number | null;
};

export type PrBadgeState = PullRequestState;

/**
 * Interpret the raw PR state string (as GitHub returns it + our "merged" /
 * "draft" flags from the backend) into one of four UI buckets.
 *
 * GitHub state is 'open' or 'closed'; closed-and-merged PRs are surfaced as
 * 'merged' and open-but-draft PRs as 'draft' by the backend refresh endpoint.
 */
export function normalizePrBadgeState(state: string): PrBadgeState {
  // A stored-link partial reports state 'unknown' until the cache syncs. An
  // unresolved/live link must keep the open (git-pull-request) treatment, never
  // the closed/destructive badge.
  if (state === 'unknown') return 'open';
  const normalized = normalizePullRequestState(state);
  return normalized === 'unknown' ? 'closed' : normalized;
}

/**
 * Returns the CSS accent color for a PR badge, matching the Agent Manager
 * visual conventions in the kilocode repo.
 *
 * The returned string is a CSS `var(--color-*)` reference from the Tailwind 4
 * palette, suitable for use with `color-mix()` inline styles.
 */
export function prAccentColor(state: PrBadgeState, reviewDecision: ReviewDecision | null): string {
  if (state === 'merged') return 'var(--color-violet-400)';
  if (state === 'closed') return 'var(--color-red-400)';
  if (state === 'draft') return 'var(--color-zinc-400)';
  // Agent Manager uses amber for requested changes and emerald for other open PRs.
  if (reviewDecision === 'changes_requested') return 'var(--color-amber-400)';
  return 'var(--color-emerald-400)';
}

/**
 * Truncate a PR title to fit in the SessionInfoDialog row.
 * Appends an ellipsis when truncated.
 */
export function truncatePrTitle(title: string | null, max = 60): string {
  if (!title) return '';
  if (title.length <= max) return title;
  return `${title.slice(0, max - 1).trimEnd()}…`;
}
