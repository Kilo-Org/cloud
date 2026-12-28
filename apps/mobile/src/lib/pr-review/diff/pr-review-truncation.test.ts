import { describe, expect, it } from 'vitest';

import {
  isPrReviewFileListTruncated,
  PR_REVIEW_TRUNCATION_BANNER_THRESHOLD,
  shouldShowTruncationBanner,
  truncationBannerCopy,
} from './pr-review-truncation';

describe('pr-review-truncation', () => {
  it('hides the banner when changedFiles is at the threshold', () => {
    expect(shouldShowTruncationBanner(PR_REVIEW_TRUNCATION_BANNER_THRESHOLD)).toBe(false);
  });

  it('hides the banner when changedFiles is below the threshold', () => {
    expect(shouldShowTruncationBanner(0)).toBe(false);
    expect(shouldShowTruncationBanner(2999)).toBe(false);
  });

  it('shows the banner when changedFiles is above the threshold', () => {
    expect(shouldShowTruncationBanner(3001)).toBe(true);
    expect(shouldShowTruncationBanner(10_000)).toBe(true);
  });

  it('renders the banner copy with the threshold + the actual file count', () => {
    expect(truncationBannerCopy(3001)).toBe(
      'Showing the first 3,000 of 3,001 changed files — GitHub API limit'
    );
    expect(truncationBannerCopy(12_345)).toBe(
      'Showing the first 3,000 of 12,345 changed files — GitHub API limit'
    );
  });
});

describe('isPrReviewFileListTruncated', () => {
  const complete = {
    hasNextPage: false,
    fetchAllFailed: false,
    changedFiles: 3,
    listedCount: 3,
  };

  it('is false when pagination is complete and counts agree', () => {
    expect(isPrReviewFileListTruncated(complete)).toBe(false);
  });

  it('is true when another page remains', () => {
    expect(isPrReviewFileListTruncated({ ...complete, hasNextPage: true })).toBe(true);
  });

  it('is true when loading all pages failed', () => {
    expect(isPrReviewFileListTruncated({ ...complete, fetchAllFailed: true })).toBe(true);
  });

  it('is true when the overview reports more changed files than listed', () => {
    const mismatch = { ...complete, changedFiles: 3001, listedCount: 3000 };
    expect(isPrReviewFileListTruncated(mismatch)).toBe(true);
  });
});
