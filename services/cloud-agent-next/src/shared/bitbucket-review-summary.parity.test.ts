import {
  BITBUCKET_LEGACY_SUMMARY_MARKER as canonicalLegacyMarker,
  BITBUCKET_MAX_COMMENT_PAGES as canonicalMaxCommentPages,
  BITBUCKET_MAX_COMMENTS as canonicalMaxComments,
  BITBUCKET_SUMMARY_AUTHOR_KIND as canonicalAuthorKind,
  BITBUCKET_SUMMARY_HEADING as canonicalHeading,
  classifyBitbucketReviewSummaryComment as classifyCanonicalSummaryComment,
  isBitbucketCodeReviewSummaryBody as isCanonicalSummaryBody,
} from '@kilocode/worker-utils';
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

describe('bitbucket review summary mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(BITBUCKET_SUMMARY_HEADING).toBe(canonicalHeading);
    expect(BITBUCKET_LEGACY_SUMMARY_MARKER).toBe(canonicalLegacyMarker);
    expect(BITBUCKET_MAX_COMMENT_PAGES).toBe(canonicalMaxCommentPages);
    expect(BITBUCKET_MAX_COMMENTS).toBe(canonicalMaxComments);
    expect(BITBUCKET_SUMMARY_AUTHOR_KIND).toBe(canonicalAuthorKind);
  });

  it('accepts and rejects the same bodies as the canonical matcher', () => {
    const bodies = [
      '## Code Review Summary\n\nNo open findings.',
      '  \n## Code Review Summary',
      '<!-- kilo-review:bitbucket:pr:42 -->\n\nEarlier summary',
      'Intro\n## Code Review Summary',
      'Looks good to me.',
      '',
    ];
    for (const body of bodies) {
      expect(isBitbucketCodeReviewSummaryBody(body)).toBe(isCanonicalSummaryBody(body));
    }
  });

  it('classifies comments identically to the canonical classifier', () => {
    const summaryBody = '## Code Review Summary\n\nNo open findings.';
    const comments = [
      { user: { kind: 'workspace_access_token' }, content: { raw: summaryBody } },
      { user: { kind: 'workspace_access_token' }, content: { raw: 'Looks good' } },
      { user: { kind: 'workspace_access_token' } },
      { user: { kind: 'user' }, content: { raw: summaryBody } },
      { user: {}, content: { raw: 'Looks good to me.' } },
      { user: {}, content: { raw: summaryBody } },
      { content: { raw: summaryBody } },
      {},
      { deleted: true, user: { kind: 'workspace_access_token' }, content: { raw: summaryBody } },
      {
        parent: { id: 1 },
        user: { kind: 'workspace_access_token' },
        content: { raw: summaryBody },
      },
      {
        inline: { path: 'src/widget.ts', to: 1 },
        user: { kind: 'workspace_access_token' },
        content: { raw: summaryBody },
      },
    ];
    for (const comment of comments) {
      expect(classifyBitbucketReviewSummaryComment(comment)).toBe(
        classifyCanonicalSummaryComment(comment)
      );
    }
  });
});
