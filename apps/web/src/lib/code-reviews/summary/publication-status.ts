import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import { GITHUB_REVIEW_SUMMARY_MARKER } from '@cloud-agent-shared/github-review-target';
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
import {
  gitLabPublicationMarker,
  readGitLabPublicationMarker,
  stripGitLabPublicationMarker,
} from './gitlab-publication-marker';

export type CodeReviewPublicationObservation =
  | { kind: 'not_applicable' }
  | { kind: 'unknown' }
  | {
      kind: 'summary';
      summaryBody: string | null;
      previousSummaryBody: string | null;
      previousSummaryObserved: boolean | null;
    };

function stripCouncilVerdictBlocks(body: string): string {
  let result = '';
  let cursor = 0;
  while (true) {
    const start = body.indexOf(COUNCIL_VERDICT_BLOCK_START, cursor);
    if (start === -1) break;
    const end = body.indexOf(COUNCIL_VERDICT_BLOCK_END, start + COUNCIL_VERDICT_BLOCK_START.length);
    if (end === -1) break;
    result += body.slice(cursor, start);
    cursor = end + COUNCIL_VERDICT_BLOCK_END.length;
  }
  if (cursor === 0) return body;
  return result + body.slice(cursor);
}

function normalizeSummaryBody(body: string): string {
  return getCurrentReviewSummaryForContext(stripCouncilVerdictBlocks(body)).trim();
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

  if (summaryBody === null || !summaryBody.includes(GITHUB_REVIEW_SUMMARY_MARKER)) {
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
    stripReviewSummaryHistory(stripCouncilVerdictBlocks(body))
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
function isGenuineCurrentReviewSummary(section: string): boolean {
  if (!section.startsWith(GITHUB_REVIEW_SUMMARY_MARKER)) return false;
  const current = stripGitLabPublicationMarker(
    section.slice(GITHUB_REVIEW_SUMMARY_MARKER.length).trim()
  ).trim();
  if (current.length === 0) return false;
  if (current.includes(REVIEW_SUMMARY_NOT_PUBLISHED_MARKER)) return false;
  return !AUTHORED_SUMMARY_SECTIONS.has(current);
}

/**
 * Whether a summary comment body carries a real current summary rather than a
 * marker-only comment or one of Kilo's own notices.
 *
 * The GitHub publication re-read uses this before it credits a comment the first
 * read did not see. The first-read classifier keeps its existing behaviour.
 */
export function hasGenuineCurrentReviewSummary(body: string): boolean {
  return isGenuineCurrentReviewSummary(currentSummarySection(body));
}

/** Why a GitLab summary observation could not be resolved either way. */
export type GitLabReviewSummaryUnknownReason =
  | 'lookup_error'
  | 'other_author_marker'
  | 'incomplete_scan'
  | 'publication_time_unavailable';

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
 * A genuine summary must carry the accepted attempt's marker, or for an
 * unmarked note, have changed after the attempt began.
 */
export function verifyGitLabReviewSummaryPublication(params: {
  observation: GitLabKiloReviewNotesObservation;
  attemptId: string | null;
  attemptStartedAt: string | null;
  previousSummaryBody: string | null;
  previousSummaryObserved: boolean | null;
}): GitLabReviewSummaryVerification {
  const { observation } = params;
  if (!observation.complete) return { kind: 'unknown', reason: 'incomplete_scan' };

  const latest = observation.trustedNotes[0];
  const section = latest === undefined ? '' : currentSummarySection(latest.body);

  if (latest !== undefined && isGenuineCurrentReviewSummary(section)) {
    const marker = readGitLabPublicationMarker(
      section.slice(GITHUB_REVIEW_SUMMARY_MARKER.length).trimStart()
    );
    const attemptMarker =
      params.attemptId === null ? null : gitLabPublicationMarker(params.attemptId);
    const updatedAt = Date.parse(latest.updatedAt);
    const startedAt = Date.parse(params.attemptStartedAt ?? '');
    if (
      attemptMarker === null ||
      (marker === null && (!Number.isFinite(updatedAt) || !Number.isFinite(startedAt)))
    ) {
      return { kind: 'unknown', reason: 'publication_time_unavailable' };
    }
    if (marker === null ? updatedAt > startedAt : marker === attemptMarker) {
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
  }

  if (observation.otherAuthorMarker) return { kind: 'unknown', reason: 'other_author_marker' };

  return { kind: 'missing' };
}

/**
 * Why a Bitbucket summary observation could not be attributed. A broker read
 * failure is reported separately by the caller; these are the cases the completions
 * callback can classify from a successful, complete read.
 */
export type BitbucketReviewSummaryUnknownReason =
  | 'attempt_time_unavailable'
  | 'summary_time_unavailable';

/** The newest durable summary comment the broker found for this pull request. */
export type BitbucketReviewSummaryObservation = {
  commentId: number;
  updatedAt: string;
};

/** Verdict for the Bitbucket publication record. */
export type BitbucketReviewSummaryVerification =
  | { kind: 'published'; commentId: number }
  | { kind: 'missing' }
  | { kind: 'unknown'; reason: BitbucketReviewSummaryUnknownReason };

/**
 * Decide whether a Bitbucket completion published its summary. The broker has
 * already proven the comment is the CLI's durable summary (top-level, non-inline,
 * authored by the workspace access token) and that the read was complete. A
 * comment updated before the attempt started is a previous attempt's summary, so
 * it proves no publication for this attempt; a missing attempt time cannot
 * attribute a present comment either way.
 */
export function verifyBitbucketReviewSummaryPublication(params: {
  summary: BitbucketReviewSummaryObservation | null;
  attemptStartedAt: string | null;
}): BitbucketReviewSummaryVerification {
  const { summary } = params;
  if (summary === null) return { kind: 'missing' };

  const startedAt = Date.parse(params.attemptStartedAt ?? '');
  if (!Number.isFinite(startedAt)) {
    return { kind: 'unknown', reason: 'attempt_time_unavailable' };
  }
  const updatedAt = Date.parse(summary.updatedAt);
  if (!Number.isFinite(updatedAt)) {
    return { kind: 'unknown', reason: 'summary_time_unavailable' };
  }
  if (updatedAt < startedAt) return { kind: 'missing' };
  return { kind: 'published', commentId: summary.commentId };
}
