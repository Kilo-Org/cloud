import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';
import { decodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import {
  detectGitUrlPlatform,
  parseGitUrlLocation,
  parseGitUrlProject,
  trimGitProjectSuffix,
} from '@kilocode/app-shared/git-url-project';

/**
 * Git URL Utilities
 *
 * Pure utility functions for parsing and extracting information from git URLs.
 * This module has no dependencies on other cloud-agent-next modules to avoid circular imports.
 */

/**
 * Extract owner/repo, group/project, or workspace/repo from a git URL.
 * Delegates to the shared project parser so every surface strips suffixes,
 * drops trailing slashes/query/fragments, and decodes segments the same way.
 *
 * @param gitUrl - The git URL to parse
 * @returns Repository path in provider format, or undefined if parsing fails
 */
export function extractRepoFromGitUrl(gitUrl: string | null | undefined): string | undefined {
  if (!gitUrl) return undefined;
  return parseGitUrlProject(gitUrl) ?? undefined;
}

export type GitPlatform = CodeReviewPlatform;

export function buildRepoBrowseUrl(gitUrl: string | null | undefined): string | undefined {
  if (!gitUrl) return undefined;

  const location = parseGitUrlLocation(gitUrl);
  if (!location) return undefined;

  const decodedPath = decodePercentEncodedSegments(location.path);
  if (
    decodedPath.includes('\\') ||
    decodedPath.split('/').some(segment => segment === '.' || segment === '..')
  ) {
    return undefined;
  }

  const origin =
    location.protocol === 'http' || location.protocol === 'https'
      ? `${location.protocol}://${location.host}${location.port ? `:${location.port}` : ''}`
      : `https://${location.host}`;
  const path = trimGitProjectSuffix(location.path);
  return `${origin}/${path}`;
}

export function detectGitPlatform(gitUrl: string | null | undefined): GitPlatform | undefined {
  return detectGitUrlPlatform(gitUrl);
}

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
