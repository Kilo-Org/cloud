import { GITHUB_API_BASE_URL } from '@kilocode/db/github-identity';

/**
 * Resolves the GitHub REST API base URL from an optional configured override.
 * Empty or whitespace-only overrides fall back to the public API, and trailing
 * slashes are stripped so callers can append paths directly.
 */
export function resolveGitHubApiBaseUrl(configured?: string): string {
  return (configured?.trim() || GITHUB_API_BASE_URL).replace(/\/+$/, '');
}

/** Builds the GitHub REST API URL for a repository resource under the resolved base. */
export function buildGitHubRepositoryApiUrl(
  owner: string,
  repo: string,
  configuredBaseUrl?: string
): string {
  return `${resolveGitHubApiBaseUrl(configuredBaseUrl)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}
