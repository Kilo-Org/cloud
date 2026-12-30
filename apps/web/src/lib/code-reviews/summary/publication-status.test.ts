import { gitLabPublicationMarker } from './gitlab-publication-marker';
import {
  COUNCIL_VERDICT_BLOCK_END,
  COUNCIL_VERDICT_BLOCK_START,
} from '@kilocode/worker-utils/code-review-council';
import {
  getCodeReviewTerminalReasonCopy,
  REVIEW_SUMMARY_NOT_PUBLISHED_MARKER,
} from '../terminal-reason-copy';
import {
  classifyCodeReviewPublication,
  verifyBitbucketReviewSummaryPublication,
  verifyGitLabReviewSummaryPublication,
} from './publication-status';

const KILO_REVIEW_MARKER = '<!-- kilo-review -->';

const currentSummary = [
  KILO_REVIEW_MARKER,
  '## Code Review Summary',
  '',
  '**Status:** No Issues Found | **Recommendation:** Merge',
].join('\n');

const previousSummaryWithHistoryFooter = [
  KILO_REVIEW_MARKER,
  '## Code Review Summary',
  '',
  '**Status:** No Issues Found | **Recommendation:** Merge',
  '',
  COUNCIL_VERDICT_BLOCK_START,
  'Council decision: merge',
  COUNCIL_VERDICT_BLOCK_END,
  '',
  '<!-- kilo-review-history -->',
  '<details>',
  '<summary><b>Previous Review Summary</b></summary>',
  '',
  '<!-- kilo-review-history-entry -->',
  '### Previous review',
  '',
  'Old findings',
  '',
  '</details>',
  '<!-- /kilo-review-history -->',
  '',
  '---',
  '<!-- kilo-usage -->',
  '<sub>Reviewed by test-model · Input: 1 · Output: 1 · Cached: 0</sub>',
  '<!-- kilo-review-guidance -->',
  '<sub>Review guidance: REVIEW.md from base branch</sub>',
].join('\n');

describe('classifyCodeReviewPublication', () => {
  it('returns unchanged when a legacy null-observed baseline matches the current summary', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary,
        previousSummaryBody: previousSummaryWithHistoryFooter,
        previousSummaryObserved: null,
      })
    ).toBe('unchanged');
  });

  it('returns published when the agent text differs under a legacy null-observed baseline', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary.replace('No Issues Found', '1 Issue Found'),
        previousSummaryBody: previousSummaryWithHistoryFooter,
        previousSummaryObserved: null,
      })
    ).toBe('published');
  });

  it('returns published when the baseline was observed with no previous body', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary,
        previousSummaryBody: null,
        previousSummaryObserved: true,
      })
    ).toBe('published');
  });

  it('returns missing when a marker-only current body has no summary wording', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: '<!-- kilo-review -->',
        previousSummaryBody: null,
        previousSummaryObserved: true,
      })
    ).toBe('missing');
  });

  it('returns missing when the current body is only the marker and reserved sections', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: [
          '<!-- kilo-review -->',
          '<!-- kilo-review-history -->',
          'old',
          '<!-- /kilo-review-history -->',
          '---',
          '<!-- kilo-usage -->',
          '<sub>Reviewed by model</sub>',
        ].join('\n'),
        previousSummaryBody: null,
        previousSummaryObserved: true,
      })
    ).toBe('missing');
  });

  it('returns unknown when the baseline observation failed even with a previous body', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary,
        previousSummaryBody: previousSummaryWithHistoryFooter,
        previousSummaryObserved: false,
      })
    ).toBe('unknown');
  });

  it('returns unknown when the baseline was never observed and has no previous body', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary,
        previousSummaryBody: null,
        previousSummaryObserved: null,
      })
    ).toBe('unknown');
  });

  it('returns missing for a null completion body even when the baseline is unavailable', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: null,
        previousSummaryBody: previousSummaryWithHistoryFooter,
        previousSummaryObserved: false,
      })
    ).toBe('missing');
  });

  it('returns missing for a completion body without the marker', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: '## Code Review Summary\n\nNo marker here',
        previousSummaryBody: previousSummaryWithHistoryFooter,
        previousSummaryObserved: true,
      })
    ).toBe('missing');
  });

  it('returns missing for a completion body without the marker even when the baseline is unavailable', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: '## Code Review Summary\n\nNo marker',
        previousSummaryBody: null,
        previousSummaryObserved: false,
      })
    ).toBe('missing');
  });

  it('keeps an unmatched council start marker after a complete pair is removed', () => {
    const previousWithOrphan = [
      currentSummary,
      '',
      COUNCIL_VERDICT_BLOCK_START,
      'Council decision: merge',
      COUNCIL_VERDICT_BLOCK_END,
      '',
      COUNCIL_VERDICT_BLOCK_START,
      'orphan without end',
    ].join('\n');

    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary,
        previousSummaryBody: previousWithOrphan,
        previousSummaryObserved: true,
      })
    ).toBe('published');
  });

  it('compares internal whitespace literally', () => {
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: currentSummary.replace('**Status:** ', '**Status:**  '),
        previousSummaryBody: currentSummary,
        previousSummaryObserved: true,
      })
    ).toBe('published');
  });

  it('passes a not_applicable observation through', () => {
    expect(classifyCodeReviewPublication({ kind: 'not_applicable' })).toBe('not_applicable');
  });

  it('passes an unknown observation through', () => {
    expect(classifyCodeReviewPublication({ kind: 'unknown' })).toBe('unknown');
  });
});

describe('council verdict block stripping', () => {
  it('strips council verdict blocks in linear time with many unclosed start markers', () => {
    const body = [
      KILO_REVIEW_MARKER,
      '## Code Review Summary',
      '',
      COUNCIL_VERDICT_BLOCK_START.repeat(20_000),
      'trailing summary',
    ].join('\n');

    const startedAt = performance.now();
    const status = classifyCodeReviewPublication({
      kind: 'summary',
      summaryBody: body,
      previousSummaryBody: '<!-- kilo-review -->\n## Code Review Summary\n\nOther',
      previousSummaryObserved: true,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(status).toBe('published');
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('preserves unmatched start markers instead of stripping them', () => {
    const baseSummary = `${KILO_REVIEW_MARKER}\n## Code Review Summary`;
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: `${baseSummary}\n${COUNCIL_VERDICT_BLOCK_START}`,
        previousSummaryBody: baseSummary,
        previousSummaryObserved: true,
      })
    ).toBe('published');
  });

  it('removes complete pairs even when multiple start markers precede one end', () => {
    const baseSummary = `${KILO_REVIEW_MARKER}\n## Code Review Summary`;
    expect(
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody: [
          baseSummary,
          COUNCIL_VERDICT_BLOCK_START,
          'first',
          COUNCIL_VERDICT_BLOCK_START,
          'second',
          COUNCIL_VERDICT_BLOCK_END,
        ].join('\n'),
        previousSummaryBody: baseSummary,
        previousSummaryObserved: true,
      })
    ).toBe('unchanged');
  });
});

describe('verifyGitLabReviewSummaryPublication', () => {
  const failureNotice = [
    KILO_REVIEW_MARKER,
    '## Code Review Summary',
    '',
    '**This review did not publish a summary.**',
    '',
    REVIEW_SUMMARY_NOT_PUBLISHED_MARKER,
  ].join('\n');

  const previousWithFailureInHistory = [
    KILO_REVIEW_MARKER,
    '## Code Review Summary',
    '',
    '**Status:** No Issues Found | **Recommendation:** Merge',
    '',
    '<!-- kilo-review-history -->',
    '<details>',
    '<summary><b>Previous Review Summary</b></summary>',
    '',
    '<!-- kilo-review-history-entry -->',
    '### Previous review',
    '',
    failureNotice,
    '',
    '</details>',
    '<!-- /kilo-review-history -->',
  ].join('\n');

  function verify(params: {
    complete?: boolean;
    trustedNotes?: Array<{ noteId: number; body: string; updatedAt?: string }>;
    otherAuthorMarker?: boolean;
    previousSummaryBody?: string | null;
    previousSummaryObserved?: boolean | null;
  }) {
    return verifyGitLabReviewSummaryPublication({
      observation: {
        complete: params.complete ?? true,
        trustedNotes: (params.trustedNotes ?? []).map(note => ({
          updatedAt: '2026-01-03T00:00:00Z',
          ...note,
        })),
        otherAuthorMarker: params.otherAuthorMarker ?? false,
      },
      attemptId: 'attempt-1',
      attemptStartedAt: '2026-01-02T00:00:00Z',
      previousSummaryBody: params.previousSummaryBody ?? null,
      previousSummaryObserved: params.previousSummaryObserved ?? true,
    });
  }

  it('verifies a genuine trusted note and reuses it', () => {
    expect(verify({ trustedNotes: [{ noteId: 7, body: currentSummary }] })).toEqual({
      kind: 'verified',
      noteId: 7,
      body: currentSummary,
      status: 'published',
    });
  });

  it('verifies a fresh edit even when the summary content is unchanged', () => {
    const result = verify({
      trustedNotes: [{ noteId: 7, body: currentSummary }],
      previousSummaryBody: previousSummaryWithHistoryFooter,
      previousSummaryObserved: true,
    });

    expect(result).toMatchObject({ kind: 'verified', status: 'unchanged' });
  });

  it('does not credit an older genuine summary to the accepted attempt', () => {
    expect(
      verify({
        trustedNotes: [{ noteId: 7, body: currentSummary, updatedAt: '2026-01-01T00:00:00Z' }],
      })
    ).toEqual({ kind: 'missing' });
  });

  it('does not credit an edit carrying a different attempt marker, even with a fresh timestamp', () => {
    const body = currentSummary.replace(
      KILO_REVIEW_MARKER,
      `${KILO_REVIEW_MARKER}\n${gitLabPublicationMarker('attempt-2')}`
    );

    expect(verify({ trustedNotes: [{ noteId: 7, body }] })).toEqual({ kind: 'missing' });
  });

  it('returns unknown when a genuine trusted summary has no usable edit time', () => {
    expect(verify({ trustedNotes: [{ noteId: 7, body: currentSummary, updatedAt: '' }] })).toEqual({
      kind: 'unknown',
      reason: 'publication_time_unavailable',
    });
  });

  it('confirms missing for a complete scan with no marker at all', () => {
    expect(verify({})).toEqual({ kind: 'missing' });
  });

  it('confirms missing when the only trusted note is the fixed failure notice', () => {
    expect(verify({ trustedNotes: [{ noteId: 8, body: failureNotice }] })).toEqual({
      kind: 'missing',
    });
  });

  it('confirms missing when a fixed legacy authored failure summary is the latest note', () => {
    const outputLimitNotice =
      getCodeReviewTerminalReasonCopy('assistant_output_limit')?.summaryBody;
    if (!outputLimitNotice) throw new Error('expected output-limit copy');
    expect(verify({ trustedNotes: [{ noteId: 14, body: outputLimitNotice }] })).toEqual({
      kind: 'missing',
    });
  });

  it('confirms missing when the latest note is the GitLab clone-failure notice', () => {
    const gitlabCloneNotice = getCodeReviewTerminalReasonCopy('repository_clone_failed', {
      platform: 'gitlab',
    })?.summaryBody;
    if (!gitlabCloneNotice) throw new Error('expected GitLab clone-failure copy');
    expect(gitlabCloneNotice.startsWith(KILO_REVIEW_MARKER)).toBe(true);
    expect(verify({ trustedNotes: [{ noteId: 15, body: gitlabCloneNotice }] })).toEqual({
      kind: 'missing',
    });
  });

  it('does not fall back to an older genuine note behind a newer authored notice', () => {
    expect(
      verify({
        trustedNotes: [
          { noteId: 8, body: failureNotice },
          { noteId: 7, body: currentSummary },
        ],
      })
    ).toEqual({ kind: 'missing' });
  });

  it('rejects a note whose canonical marker survives only inside collapsed history', () => {
    const markerOnlyInHistory = [
      '## Code Review Summary',
      '',
      '**Status:** No Issues Found',
      '',
      '<!-- kilo-review-history -->',
      '<details>',
      '<summary><b>Previous Review Summary</b></summary>',
      '',
      '<!-- kilo-review-history-entry -->',
      '### Previous review',
      '',
      KILO_REVIEW_MARKER,
      'old findings',
      '',
      '</details>',
      '<!-- /kilo-review-history -->',
    ].join('\n');

    expect(verify({ trustedNotes: [{ noteId: 13, body: markerOnlyInHistory }] })).toEqual({
      kind: 'missing',
    });
  });

  it('confirms missing when the trusted note current section is empty', () => {
    const emptyCurrent = [
      KILO_REVIEW_MARKER,
      '<!-- kilo-review-history -->',
      '<details>',
      '<summary><b>Previous Review Summary</b></summary>',
      '',
      '<!-- kilo-review-history-entry -->',
      '### Previous review',
      '',
      'old findings',
      '',
      '</details>',
      '<!-- /kilo-review-history -->',
    ].join('\n');

    expect(verify({ trustedNotes: [{ noteId: 9, body: emptyCurrent }] })).toEqual({
      kind: 'missing',
    });
  });

  it('ignores the failure subtype that appears only in collapsed history', () => {
    expect(
      verify({ trustedNotes: [{ noteId: 10, body: previousWithFailureInHistory }] })
    ).toMatchObject({ kind: 'verified', noteId: 10 });
  });

  it('is unknown with a reason when another author carries the marker and no trusted note is genuine', () => {
    expect(
      verify({ otherAuthorMarker: true, trustedNotes: [{ noteId: 11, body: failureNotice }] })
    ).toEqual({ kind: 'unknown', reason: 'other_author_marker' });
  });

  it('is unknown with a reason for an incomplete scan with no genuine trusted note', () => {
    expect(verify({ complete: false })).toEqual({ kind: 'unknown', reason: 'incomplete_scan' });
  });

  it('does not verify a note when an incomplete scan may have missed a newer note', () => {
    expect(
      verify({ complete: false, trustedNotes: [{ noteId: 12, body: currentSummary }] })
    ).toEqual({ kind: 'unknown', reason: 'incomplete_scan' });
  });
});

describe('verifyBitbucketReviewSummaryPublication', () => {
  const attemptStartedAt = '2026-06-24T13:30:00.000Z';

  it('records published when the summary was updated during the attempt', () => {
    expect(
      verifyBitbucketReviewSummaryPublication({
        summary: { commentId: 7, updatedAt: '2026-06-24T13:45:00.000Z' },
        attemptStartedAt,
      })
    ).toEqual({ kind: 'published', commentId: 7 });
  });

  it('records published when the summary was created at the attempt start', () => {
    expect(
      verifyBitbucketReviewSummaryPublication({
        summary: { commentId: 7, updatedAt: attemptStartedAt },
        attemptStartedAt,
      })
    ).toEqual({ kind: 'published', commentId: 7 });
  });

  it('records missing when the complete read found no summary', () => {
    expect(verifyBitbucketReviewSummaryPublication({ summary: null, attemptStartedAt })).toEqual({
      kind: 'missing',
    });
  });

  it('records missing for a stale summary from a previous attempt', () => {
    expect(
      verifyBitbucketReviewSummaryPublication({
        summary: { commentId: 7, updatedAt: '2026-06-23T12:00:00.000Z' },
        attemptStartedAt,
      })
    ).toEqual({ kind: 'missing' });
  });

  it('stays unknown when the attempt start is unavailable', () => {
    expect(
      verifyBitbucketReviewSummaryPublication({
        summary: { commentId: 7, updatedAt: '2026-06-24T13:45:00.000Z' },
        attemptStartedAt: null,
      })
    ).toEqual({ kind: 'unknown', reason: 'attempt_time_unavailable' });
  });

  it('stays unknown when the summary time is unreadable', () => {
    expect(
      verifyBitbucketReviewSummaryPublication({
        summary: { commentId: 7, updatedAt: 'not-a-date' },
        attemptStartedAt,
      })
    ).toEqual({ kind: 'unknown', reason: 'summary_time_unavailable' });
  });
});
