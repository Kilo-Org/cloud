import { resolveGitHubApiBaseUrl } from '@kilocode/db/github-identity';

export { resolveGitHubApiBaseUrl };

/** Builds the GitHub REST API URL for a repository resource under the resolved base. */
export function buildGitHubRepositoryApiUrl(
  owner: string,
  repo: string,
  configuredBaseUrl?: string
): string {
  return `${resolveGitHubApiBaseUrl(configuredBaseUrl)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}
