import {
  COUNCIL_VERDICT_BLOCK_DELIMITERS as canonicalCouncilVerdictBlockDelimiters,
  REVIEW_SUMMARY_FOOTER_MARKERS as canonicalFooterMarkers,
  REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS as canonicalHistoryBlockDelimiters,
  REVIEW_SUMMARY_HISTORY_ENTRY as canonicalHistoryEntry,
  REVIEW_SUMMARY_MARKER as canonicalSummaryMarker,
  REVIEW_SUMMARY_MISSING_MARKER as canonicalSummaryMissingMarker,
  REVIEW_SUMMARY_PUBLICATION_FAILURE_MARKER as canonicalPublicationFailureMarker,
  createCouncilVerdictBlockPattern as createCanonicalCouncilVerdictBlockPattern,
  createReviewHistoryBlockPattern as createCanonicalReviewHistoryBlockPattern,
} from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';
import {
  COUNCIL_VERDICT_BLOCK_DELIMITERS,
  GITHUB_REVIEW_PUBLICATION_FAILURE_MARKER,
  GITHUB_REVIEW_SUMMARY_MARKER,
  GITHUB_REVIEW_SUMMARY_MISSING_MARKER,
  REVIEW_SUMMARY_FOOTER_MARKERS,
  REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS,
  REVIEW_SUMMARY_HISTORY_ENTRY,
  createCouncilVerdictBlockPattern,
  createReviewHistoryBlockPattern,
} from './github-review-target.js';

describe('github review summary marker mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(GITHUB_REVIEW_SUMMARY_MARKER).toBe(canonicalSummaryMarker);
    expect(GITHUB_REVIEW_SUMMARY_MISSING_MARKER).toBe(canonicalSummaryMissingMarker);
    expect(GITHUB_REVIEW_PUBLICATION_FAILURE_MARKER).toBe(canonicalPublicationFailureMarker);
    expect(REVIEW_SUMMARY_HISTORY_ENTRY).toBe(canonicalHistoryEntry);
    expect(REVIEW_SUMMARY_FOOTER_MARKERS).toEqual(canonicalFooterMarkers);
    expect(REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS).toEqual(canonicalHistoryBlockDelimiters);
    expect(COUNCIL_VERDICT_BLOCK_DELIMITERS).toEqual(canonicalCouncilVerdictBlockDelimiters);
  });

  it('matches and strips the same blocks as the canonical patterns', () => {
    const bodies = [
      'Summary\n<!-- kilo-review-history -->old<!-- /kilo-review-history -->\nTail',
      'Summary\n<!-- kilo-council-verdict:start -->\nverdict\n<!-- kilo-council-verdict:end -->\nTail',
      '<!-- kilo-review-history -->unclosed',
      '<!-- kilo-council-verdict:end -->stray',
      'No reserved blocks here.',
    ];
    for (const body of bodies) {
      const history = createReviewHistoryBlockPattern();
      const canonicalHistory = createCanonicalReviewHistoryBlockPattern();
      expect(history.source).toBe(canonicalHistory.source);
      expect(history.flags).toBe(canonicalHistory.flags);
      expect(body.match(history)?.[0] ?? null).toBe(body.match(canonicalHistory)?.[0] ?? null);
      expect(body.replace(history, '')).toBe(body.replace(canonicalHistory, ''));

      const council = createCouncilVerdictBlockPattern();
      const canonicalCouncil = createCanonicalCouncilVerdictBlockPattern();
      expect(council.source).toBe(canonicalCouncil.source);
      expect(council.flags).toBe(canonicalCouncil.flags);
      expect(body.match(council)?.[0] ?? null).toBe(body.match(canonicalCouncil)?.[0] ?? null);
      expect(body.replace(council, '')).toBe(body.replace(canonicalCouncil, ''));
    }
  });
});
