import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';

/**
 * Git URL Utilities
 *
 * Pure utility functions for parsing and extracting information from git URLs.
 * This module has no dependencies on other cloud-agent-next modules to avoid circular imports.
 */

export {
  buildRepoBrowseUrl,
  detectGitPlatform,
  extractRepoFromGitUrl,
} from '@kilocode/app-shared/git-url-project';

export type GitPlatform = CodeReviewPlatform;

/**
 * Find all GitHub, GitLab, or Bitbucket URLs in free-form text, in order of appearance.
 *
 * Useful for detecting when a user pastes links to issues, PRs, etc.
 * Returns all matches so the caller can iterate and pick the first one
 * that corresponds to a connected repository.
 */
export function findAllGitPlatformUrls(text: string): string[] {
  const matches = text.matchAll(
    /https?:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[^\s)>\]]+/g
  );
  return Array.from(matches, m => m[0].replace(/[.,;:!?]+$/, ''));
}
