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
} from './review-summary-markers';

describe('review summary markers', () => {
  it('keeps the persisted marker strings byte-for-byte stable', () => {
    expect({
      summary: KILO_REVIEW_SUMMARY_MARKER,
      publicationFailure: KILO_REVIEW_PUBLICATION_FAILURE_MARKER,
      summaryMissing: KILO_REVIEW_SUMMARY_MISSING_MARKER,
      historyStart: KILO_REVIEW_HISTORY_START,
      historyEnd: KILO_REVIEW_HISTORY_END,
      historyEntry: KILO_REVIEW_HISTORY_ENTRY,
      councilStart: KILO_COUNCIL_VERDICT_START,
      councilEnd: KILO_COUNCIL_VERDICT_END,
      usage: KILO_USAGE_FOOTER_MARKER,
      guidance: KILO_REVIEW_GUIDANCE_MARKER,
    }).toEqual({
      summary: '<!-- kilo-review -->',
      publicationFailure: '<!-- kilo-review-publication-failure -->',
      summaryMissing: '<!-- kilo-review-summary-missing -->',
      historyStart: '<!-- kilo-review-history -->',
      historyEnd: '<!-- /kilo-review-history -->',
      historyEntry: '<!-- kilo-review-history-entry -->',
      councilStart: '<!-- kilo-council-verdict:start -->',
      councilEnd: '<!-- kilo-council-verdict:end -->',
      usage: '<!-- kilo-usage -->',
      guidance: '<!-- kilo-review-guidance -->',
    });
  });

  it('defines ten distinct markers', () => {
    const markers = [
      KILO_REVIEW_SUMMARY_MARKER,
      KILO_REVIEW_PUBLICATION_FAILURE_MARKER,
      KILO_REVIEW_SUMMARY_MISSING_MARKER,
      KILO_REVIEW_HISTORY_START,
      KILO_REVIEW_HISTORY_END,
      KILO_REVIEW_HISTORY_ENTRY,
      KILO_COUNCIL_VERDICT_START,
      KILO_COUNCIL_VERDICT_END,
      KILO_USAGE_FOOTER_MARKER,
      KILO_REVIEW_GUIDANCE_MARKER,
    ];
    expect(new Set(markers).size).toBe(10);
  });
});
