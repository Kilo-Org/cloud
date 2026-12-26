// Pure file-level types and constants for the PR review diff viewer. Lives
// in a module with no React / react-query imports so it can be tested in
// plain Node.

import { FILES_MAX_LISTED, FILES_MAX_PAGES } from '@kilocode/app-shared/pr-review';

export type PrReviewFile = {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
  patchMissing: boolean;
};

/**
 * The PR diff status vocabulary names a deleted file `removed`. Providers may
 * spell it `deleted` (GitLab) or `removed` (GitHub), so canonicalize before
 * display or mapping. Unknown statuses pass through unchanged.
 */
export function canonicalPrReviewFileStatus(status: string): string {
  return status === 'deleted' ? 'removed' : status;
}

export const PR_REVIEW_MAX_LISTED_FILES = FILES_MAX_LISTED;

// Server caps cursor at 60 (per the S2 read DTO contract). Pages after
// 60 are silently dropped; this is the same boundary the server uses
// for "no more pages" detection, so the client never asks for page 61.
export const PR_REVIEW_MAX_PAGES = FILES_MAX_PAGES;
