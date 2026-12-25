import { gitUrlRepoName } from '@kilocode/app-shared/git-url-project';
import { USAGE_DIMENSION_MAX_LENGTH } from '@kilocode/usage-contracts';

/**
 * Values that name a git repository URL: scheme URLs (`https`, `http`, `ssh`)
 * without whitespace, query or fragment in the path, and SCP-style
 * (`git@host:owner/repo`) addresses.
 */
const GIT_URL_PATTERN = /^(?:(?:https?|ssh):\/\/[^/]+\/[^\s?#]+|git@[^:]+:\S+)$/i;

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

  // Truncate first to prevent processing extremely long strings
  const truncated = projectId.substring(0, USAGE_DIMENSION_MAX_LENGTH);

  if (!GIT_URL_PATTERN.test(truncated)) {
    return truncated;
  }

  return gitUrlRepoName(truncated) ?? truncated;
}
