import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import {
  COUNCIL_VERDICT_BLOCK_END,
  COUNCIL_VERDICT_BLOCK_START,
} from '@kilocode/worker-utils/code-review-council';
import { getCurrentReviewSummaryForContext, stripReviewSummaryHistory } from './history';
import { stripReviewSummaryFooter } from './usage-footer';
import {
  listAuthoredSummaryBodies,
  REVIEW_SUMMARY_NOT_PUBLISHED_MARKER,
} from '../terminal-reason-copy';
import type { GitLabKiloReviewNotesObservation } from '@/lib/integrations/platforms/gitlab/adapter';

const KILO_REVIEW_MARKER = '<!-- kilo-review -->';

export type CodeReviewPublicationObservation =
  | { kind: 'not_applicable' }
  | { kind: 'unknown' }
  | {
      kind: 'summary';
      summaryBody: string | null;
      previousSummaryBody: string | null;
      previousSummaryObserved: boolean | null;
    };

const COUNCIL_VERDICT_BLOCK_PATTERN = new RegExp(
  `${COUNCIL_VERDICT_BLOCK_START}[\\s\\S]*?${COUNCIL_VERDICT_BLOCK_END}`,
  'g'
);

function normalizeSummaryBody(body: string): string {
  return getCurrentReviewSummaryForContext(body.replace(COUNCIL_VERDICT_BLOCK_PATTERN, '')).trim();
}

export function classifyCodeReviewPublication(
  observation: CodeReviewPublicationObservation
): CodeReviewPublicationStatus {
  if (observation.kind === 'not_applicable') {
    return CodeReviewPublicationStatus.NotApplicable;
  }

  if (observation.kind === 'unknown') {
    return CodeReviewPublicationStatus.Unknown;
  }

  const { summaryBody, previousSummaryBody, previousSummaryObserved } = observation;

  if (summaryBody === null || !summaryBody.includes(KILO_REVIEW_MARKER)) {
    return CodeReviewPublicationStatus.Missing;
  }

  // A comment that carries only the marker and reserved sections (history,
  // footer, council) is not a published summary, so the previous-summary
  // short-circuit must not treat it as published.
  if (normalizeSummaryBody(summaryBody).length === 0) {
    return CodeReviewPublicationStatus.Missing;
  }

  const baselineUnavailable =
    previousSummaryObserved === false ||
    (previousSummaryObserved === null && previousSummaryBody === null);

  if (baselineUnavailable) {
    return CodeReviewPublicationStatus.Unknown;
  }

  if (previousSummaryBody === null) {
    return CodeReviewPublicationStatus.Published;
  }

  const currentSummary = normalizeSummaryBody(summaryBody);
  const previousSummary = normalizeSummaryBody(previousSummaryBody);

  return currentSummary === previousSummary
    ? CodeReviewPublicationStatus.Unchanged
    : CodeReviewPublicationStatus.Published;
}

/**
 * The whole comment outside the collapsed history, footer and council block,
 * with the marker intact. A marker that survives only inside collapsed history
 * is not in this section.
 */
function currentSummarySection(body: string): string {
  return stripReviewSummaryFooter(
    stripReviewSummaryHistory(body.replace(COUNCIL_VERDICT_BLOCK_PATTERN, ''))
  ).trim();
}

const AUTHORED_SUMMARY_SECTIONS = new Set(
  listAuthoredSummaryBodies().map(body => normalizeSummaryBody(body))
);

/**
 * A current summary section is genuine when it starts with the canonical marker,
 * carries summary content, and is not one of Kilo's fixed authored notices. The
 * marker is required in the current section, so a note whose marker survives
 * only inside collapsed history, or whose current section is a failure notice,
 * proves no publication.
 */
function isGenuineCurrentReviewSummary(body: string): boolean {
  const section = currentSummarySection(body);
  if (!section.startsWith(KILO_REVIEW_MARKER)) return false;
  const current = section.slice(KILO_REVIEW_MARKER.length).trim();
  if (current.length === 0) return false;
  if (current.includes(REVIEW_SUMMARY_NOT_PUBLISHED_MARKER)) return false;
  return !AUTHORED_SUMMARY_SECTIONS.has(current);
}

/** Why a GitLab summary observation could not be resolved either way. */
export type GitLabReviewSummaryUnknownReason =
  | 'lookup_error'
  | 'other_author_marker'
  | 'incomplete_scan';

/** Verdict for the web GitLab publication gate. */
export type GitLabReviewSummaryVerification =
  | {
      kind: 'verified';
      noteId: number;
      body: string;
      status: CodeReviewPublicationStatus;
    }
  | { kind: 'missing' }
  | { kind: 'unknown'; reason: GitLabReviewSummaryUnknownReason };

/**
 * Decide whether a GitLab completion published a summary, from one bounded
 * note observation.
 *
 * Only the newest trusted (current-credential-author) note is read: a genuine
 * current summary section verifies publication and is reused for classification
 * and update, and an older genuine note cannot fall back behind a newer authored
 * notice or an empty current section. A different-author marker, or an
 * incomplete scan, is unknown: author identity can change when a project token
 * is rotated, and a partial scan cannot prove absence. Only a complete scan with
 * no genuine latest trusted note and no other-author marker is a confirmed
 * missing publication.
 */
export function verifyGitLabReviewSummaryPublication(params: {
  observation: GitLabKiloReviewNotesObservation;
  previousSummaryBody: string | null;
  previousSummaryObserved: boolean | null;
}): GitLabReviewSummaryVerification {
  const { observation } = params;
  const latest = observation.trustedNotes[0];

  if (latest !== undefined && isGenuineCurrentReviewSummary(latest.body)) {
    return {
      kind: 'verified',
      noteId: latest.noteId,
      body: latest.body,
      status: classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: latest.body,
        previousSummaryBody: params.previousSummaryBody,
        previousSummaryObserved: params.previousSummaryObserved,
      }),
    };
  }

  if (!observation.complete) return { kind: 'unknown', reason: 'incomplete_scan' };
  if (observation.otherAuthorMarker) return { kind: 'unknown', reason: 'other_author_marker' };

  return { kind: 'missing' };
}
