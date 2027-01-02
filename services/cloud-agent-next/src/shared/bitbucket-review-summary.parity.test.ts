import {
  BITBUCKET_LEGACY_SUMMARY_MARKER as canonicalLegacyMarker,
  BITBUCKET_MAX_COMMENT_PAGES as canonicalMaxCommentPages,
  BITBUCKET_MAX_COMMENTS as canonicalMaxComments,
  BITBUCKET_SUMMARY_AUTHOR_KIND as canonicalAuthorKind,
  BITBUCKET_SUMMARY_HEADING as canonicalHeading,
  isBitbucketCodeReviewSummaryBody as isCanonicalSummaryBody,
} from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_LEGACY_SUMMARY_MARKER,
  BITBUCKET_MAX_COMMENT_PAGES,
  BITBUCKET_MAX_COMMENTS,
  BITBUCKET_SUMMARY_AUTHOR_KIND,
  BITBUCKET_SUMMARY_HEADING,
  isBitbucketCodeReviewSummaryBody,
} from './bitbucket-review-summary.js';

describe('bitbucket review summary mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(BITBUCKET_SUMMARY_HEADING).toBe(canonicalHeading);
    expect(BITBUCKET_LEGACY_SUMMARY_MARKER).toBe(canonicalLegacyMarker);
    expect(BITBUCKET_SUMMARY_AUTHOR_KIND).toBe(canonicalAuthorKind);
    expect(BITBUCKET_MAX_COMMENT_PAGES).toBe(canonicalMaxCommentPages);
    expect(BITBUCKET_MAX_COMMENTS).toBe(canonicalMaxComments);
  });

  it('defines the canonical author kind and comment scan caps', () => {
    expect(canonicalAuthorKind).toBe('workspace_access_token');
    expect(canonicalMaxCommentPages).toBe(50);
    expect(canonicalMaxComments).toBe(1_000);
    expect(BITBUCKET_SUMMARY_AUTHOR_KIND).toBe('workspace_access_token');
    expect(BITBUCKET_MAX_COMMENT_PAGES).toBe(50);
    expect(BITBUCKET_MAX_COMMENTS).toBe(1_000);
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
});
