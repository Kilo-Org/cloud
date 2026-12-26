/**
 * Pure selectors for the review-submit sheet: the stale-head copy and the
 * review events GitHub accepts. Kept out of the component so they are
 * unit-testable without mounting the sheet.
 */

import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { type ReviewEvent } from '@kilocode/app-shared/pr-review';
import { type ProviderReviewEvent } from '@kilocode/app-shared/provider-review';

/**
 * Canonical metadata for every review event the submit sheet offers: the
 * GitHub `ReviewEvent` value, the provider submit event, and its label key.
 */
export type ReviewEventOption = {
  readonly event: ReviewEvent;
  readonly providerEvent: ProviderReviewEvent;
  readonly labelKey: string;
};

const REVIEW_EVENT_OPTIONS_BY_EVENT = {
  APPROVE: {
    event: 'APPROVE',
    providerEvent: 'approve',
    labelKey: 'common.approve',
  },
  REQUEST_CHANGES: {
    event: 'REQUEST_CHANGES',
    providerEvent: 'request_changes',
    labelKey: 'prReview.eventChips.requestChanges',
  },
  COMMENT: {
    event: 'COMMENT',
    providerEvent: 'comment',
    labelKey: 'prReview.eventChips.comment',
  },
} as const satisfies Record<ReviewEvent, ReviewEventOption>;

const DEFAULT_REVIEW_EVENT_ORDER = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'] as const;

/** The fixed chip row when the caller supplies no provider capability list. */
export const DEFAULT_REVIEW_EVENT_OPTIONS: readonly ReviewEventOption[] =
  DEFAULT_REVIEW_EVENT_ORDER.map(event => REVIEW_EVENT_OPTIONS_BY_EVENT[event]);

/** The options to render, preserving a supplied provider list's order. */
export function selectReviewEventOptions(
  events?: readonly ProviderReviewEvent[]
): readonly ReviewEventOption[] {
  if (!events) {
    return DEFAULT_REVIEW_EVENT_OPTIONS;
  }
  return events.map(providerEvent => {
    const option = Object.values(REVIEW_EVENT_OPTIONS_BY_EVENT).find(
      candidate => candidate.providerEvent === providerEvent
    );
    if (!option) {
      throw new Error(`Unknown provider review event: ${providerEvent}`);
    }
    return option;
  });
}

/** The provider submit event matching a selected GitHub review event. */
export function selectProviderReviewEvent(event: ReviewEvent): ProviderReviewEvent {
  return REVIEW_EVENT_OPTIONS_BY_EVENT[event].providerEvent;
}

/**
 * The review events to offer on a GitHub pull request. GitHub rejects an
 * approval or a change request from the pull request author with 422 ("Can
 * not approve your own pull request"), so the author can only comment.
 * `undefined` keeps the fixed three-option chip row.
 */
export function selectGitHubReviewEvents(args: {
  authorLogin: string | undefined;
  viewerLogin: string | null;
}): readonly ProviderReviewEvent[] | undefined {
  const { authorLogin, viewerLogin } = args;
  if (authorLogin === undefined || viewerLogin === null) {
    return undefined;
  }
  return authorLogin.toLowerCase() === viewerLogin.toLowerCase() ? ['comment'] : undefined;
}

export function selectSubmitCtaLabel(args: { freshCount: number; totalCount: number }): string {
  if (args.totalCount > args.freshCount) {
    return i18n.t('prReview.submit.submitCountOfTotal', {
      count: args.freshCount,
      freshCount: args.freshCount,
      totalCount: args.totalCount,
      displayFreshCount: formatNumber(args.freshCount, i18n.language),
      displayTotalCount: formatNumber(args.totalCount, i18n.language),
    });
  }
  return i18n.t('prReview.submit.submitReview');
}

export function selectPartialSubmitMessage(args: {
  freshCount: number;
  staleCount: number;
}): string | null {
  if (args.staleCount === 0) {
    return null;
  }
  // Each count drives its own clause: one fixed string cannot inflect two
  // numbers, so a single posted or single stale comment would keep the plural
  // form of both. The fresh clause carries its catalog's own sentence
  // separator — a space after the terminator in most catalogs, none in
  // Japanese and Chinese — so the composition adds nothing between them.
  const fresh = i18n.t('prReview.submit.partialPostedFresh', {
    count: args.freshCount,
    displayFreshCount: formatNumber(args.freshCount, i18n.language),
  });
  const stale = i18n.t('prReview.submit.partialPostedStale', {
    count: args.staleCount,
    displayStaleCount: formatNumber(args.staleCount, i18n.language),
  });
  return `${fresh}${stale}`;
}
