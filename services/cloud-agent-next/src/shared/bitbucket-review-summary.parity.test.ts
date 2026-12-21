import {
  BITBUCKET_LEGACY_SUMMARY_MARKER as canonicalLegacyMarker,
  BITBUCKET_SUMMARY_HEADING as canonicalHeading,
  isBitbucketCodeReviewSummaryBody as isCanonicalSummaryBody,
} from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_LEGACY_SUMMARY_MARKER,
  BITBUCKET_SUMMARY_HEADING,
  isBitbucketCodeReviewSummaryBody,
} from './bitbucket-review-summary.js';

describe('bitbucket review summary mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(BITBUCKET_SUMMARY_HEADING).toBe(canonicalHeading);
    expect(BITBUCKET_LEGACY_SUMMARY_MARKER).toBe(canonicalLegacyMarker);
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
