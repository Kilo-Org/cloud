import { gitUrlRepoName } from '@kilocode/app-shared/git-url-project';

/**
 * Normalizes a project identifier by extracting the repository name from git URLs
 * and truncating to a maximum length.
 * If the project is a git repository URL, extracts the repository name.
 * Otherwise, returns the project ID as-is.
 * The result is always truncated to 256 characters maximum.
 *
 * @param projectId - The project identifier (could be a URL or plain string)
 * @returns The normalized project name, truncated to 256 characters, or null
 *
 * @example
 * normalizeProjectId('https://github.com/Kilo-Org/handbook.git') // returns 'handbook'
 * normalizeProjectId('https://github.com/Kilo-Org/handbook') // returns 'handbook'
 * normalizeProjectId('git@github.com:Kilo-Org/handbook.git') // returns 'handbook'
 * normalizeProjectId('my-project') // returns 'my-project'
 * normalizeProjectId(null) // returns null
 */
export function normalizeProjectId(projectId: string | null): string | null {
  if (!projectId) {
    return null;
  }

  // Truncate to 256 characters first to prevent processing extremely long strings
  const truncated = projectId.substring(0, 256);

  // Only recognized URL shapes are parsed. HTTP(S) and ssh URLs need a host and
  // a non-empty path with no whitespace, query or fragment; the scp form needs
  // no whitespace. Plain project ids and everything else stay as-is.
  const protocolUrlPattern = /^(?:https?|ssh):\/\/[^/\s?#]+\/[^\s?#]+$/i;
  const scpUrlPattern = /^git@[^:\s]+:[^\s]+$/i;
  if (!protocolUrlPattern.test(truncated) && !scpUrlPattern.test(truncated)) {
    return truncated;
  }

  const repoName = gitUrlRepoName(truncated);
  // PostgreSQL text rejects NUL, which `%00` decodes to: keep the input then.
  if (!repoName || repoName.includes('\u0000')) {
    return truncated;
  }

  return repoName;
}
