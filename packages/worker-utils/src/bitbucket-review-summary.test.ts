import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_LEGACY_SUMMARY_MARKER,
  BITBUCKET_MAX_COMMENT_PAGES,
  BITBUCKET_MAX_COMMENTS,
  BITBUCKET_SUMMARY_AUTHOR_KIND,
  BITBUCKET_SUMMARY_HEADING,
  classifyBitbucketReviewSummaryComment,
  isBitbucketCodeReviewSummaryBody,
} from './bitbucket-review-summary.js';

describe('isBitbucketCodeReviewSummaryBody', () => {
  it.each([
    ['heading at start', `${BITBUCKET_SUMMARY_HEADING}\n\nBody`],
    ['heading after leading whitespace', `\n  ${BITBUCKET_SUMMARY_HEADING}\n\nBody`],
    ['legacy marker anywhere', `Earlier\n${BITBUCKET_LEGACY_SUMMARY_MARKER}42 -->\nBody`],
  ])('accepts a %s', (_name, body) => {
    expect(isBitbucketCodeReviewSummaryBody(body)).toBe(true);
  });

  it.each([
    ['ordinary body', 'Looks good to me.'],
    ['empty body', ''],
    ['heading not at start', `Intro\n${BITBUCKET_SUMMARY_HEADING}`],
    ['truncated legacy marker', '<!-- kilo-review:bitbucket:pr'],
  ])('rejects a %s', (_name, body) => {
    expect(isBitbucketCodeReviewSummaryBody(body)).toBe(false);
  });
});

describe('Bitbucket summary scan contract', () => {
  it('exports the shared comment scan caps and author kind', () => {
    expect(BITBUCKET_MAX_COMMENT_PAGES).toBe(50);
    expect(BITBUCKET_MAX_COMMENTS).toBe(1000);
    expect(BITBUCKET_SUMMARY_AUTHOR_KIND).toBe('workspace_access_token');
  });
});

describe('classifyBitbucketReviewSummaryComment', () => {
  const summaryBody = `${BITBUCKET_SUMMARY_HEADING}\n\nNo open findings.`;

  it.each([
    [
      'an owned summary',
      { user: { kind: 'workspace_access_token' }, content: { raw: summaryBody } },
      'candidate',
    ],
    [
      'a legacy owned summary',
      {
        user: { kind: 'workspace_access_token' },
        content: { raw: `${BITBUCKET_LEGACY_SUMMARY_MARKER}42 -->` },
      },
      'candidate',
    ],
    [
      'an owned non-summary comment',
      { user: { kind: 'workspace_access_token' }, content: { raw: 'Looks good' } },
      'not_candidate',
    ],
    [
      'an owned comment missing body',
      { user: { kind: 'workspace_access_token' } },
      'incomplete_candidate',
    ],
    [
      'a foreign known author kind',
      { user: { kind: 'user' }, content: { raw: summaryBody } },
      'not_candidate',
    ],
    [
      'a human comment without kind',
      { user: {}, content: { raw: 'Looks good to me.' } },
      'not_candidate',
    ],
    [
      'a summary-shaped comment without kind',
      { user: {}, content: { raw: summaryBody } },
      'incomplete_candidate',
    ],
    [
      'a summary-shaped comment without author',
      { content: { raw: summaryBody } },
      'incomplete_candidate',
    ],
    ['a comment without author or body', {}, 'incomplete_candidate'],
    [
      'a deleted summary',
      {
        deleted: true,
        user: { kind: 'workspace_access_token' },
        content: { raw: summaryBody },
      },
      'not_candidate',
    ],
    [
      'a reply summary',
      {
        parent: { id: 1 },
        user: { kind: 'workspace_access_token' },
        content: { raw: summaryBody },
      },
      'not_candidate',
    ],
    [
      'an inline summary',
      {
        inline: { path: 'src/widget.ts', to: 1 },
        user: { kind: 'workspace_access_token' },
        content: { raw: summaryBody },
      },
      'not_candidate',
    ],
  ])('classifies %s', (_name, comment, expected) => {
    expect(classifyBitbucketReviewSummaryComment(comment)).toBe(expected);
  });
});
