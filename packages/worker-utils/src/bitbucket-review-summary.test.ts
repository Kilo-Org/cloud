import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_LEGACY_SUMMARY_MARKER,
  BITBUCKET_SUMMARY_HEADING,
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
