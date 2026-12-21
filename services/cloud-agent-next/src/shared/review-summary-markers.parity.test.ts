import {
  KILO_COUNCIL_VERDICT_END as canonicalCouncilEnd,
  KILO_COUNCIL_VERDICT_START as canonicalCouncilStart,
  KILO_REVIEW_GUIDANCE_MARKER as canonicalGuidance,
  KILO_REVIEW_HISTORY_END as canonicalHistoryEnd,
  KILO_REVIEW_HISTORY_ENTRY as canonicalHistoryEntry,
  KILO_REVIEW_HISTORY_START as canonicalHistoryStart,
  KILO_REVIEW_PUBLICATION_FAILURE_MARKER as canonicalPublicationFailure,
  KILO_REVIEW_SUMMARY_MARKER as canonicalSummary,
  KILO_REVIEW_SUMMARY_MISSING_MARKER as canonicalSummaryMissing,
  KILO_USAGE_FOOTER_MARKER as canonicalUsageFooter,
} from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';
import {
  KILO_COUNCIL_VERDICT_END,
  KILO_COUNCIL_VERDICT_START,
  KILO_REVIEW_GUIDANCE_MARKER,
  KILO_REVIEW_HISTORY_END,
  KILO_REVIEW_HISTORY_ENTRY,
  KILO_REVIEW_HISTORY_START,
  KILO_REVIEW_PUBLICATION_FAILURE_MARKER,
  KILO_REVIEW_SUMMARY_MARKER,
  KILO_REVIEW_SUMMARY_MISSING_MARKER,
  KILO_USAGE_FOOTER_MARKER,
} from './review-summary-markers.js';

describe('review summary marker mirror parity', () => {
  it('uses the same marker strings as the canonical contract', () => {
    expect({
      summary: KILO_REVIEW_SUMMARY_MARKER,
      publicationFailure: KILO_REVIEW_PUBLICATION_FAILURE_MARKER,
      summaryMissing: KILO_REVIEW_SUMMARY_MISSING_MARKER,
      historyStart: KILO_REVIEW_HISTORY_START,
      historyEnd: KILO_REVIEW_HISTORY_END,
      historyEntry: KILO_REVIEW_HISTORY_ENTRY,
      councilStart: KILO_COUNCIL_VERDICT_START,
      councilEnd: KILO_COUNCIL_VERDICT_END,
      usageFooter: KILO_USAGE_FOOTER_MARKER,
      guidance: KILO_REVIEW_GUIDANCE_MARKER,
    }).toEqual({
      summary: canonicalSummary,
      publicationFailure: canonicalPublicationFailure,
      summaryMissing: canonicalSummaryMissing,
      historyStart: canonicalHistoryStart,
      historyEnd: canonicalHistoryEnd,
      historyEntry: canonicalHistoryEntry,
      councilStart: canonicalCouncilStart,
      councilEnd: canonicalCouncilEnd,
      usageFooter: canonicalUsageFooter,
      guidance: canonicalGuidance,
    });
  });
});
