import { gitUrlRepositoryName } from '@kilocode/app-shared/git-url-project';
import { USAGE_DIMENSION_MAX_LENGTH } from '@kilocode/usage-contracts';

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

  // Only protocol URLs and git@host: scp forms without whitespace are git URLs.
  const isProtocolUrl = /^(?:https?|ssh):\/\//i.test(truncated);
  const isScpUrl = /^git@[^:]+:\S+$/i.test(truncated);
  if (/\s/.test(truncated) || (!isProtocolUrl && !isScpUrl)) {
    return truncated;
  }

  // URLs carrying a query or fragment are kept verbatim.
  if (isProtocolUrl && /[?#]/.test(truncated)) {
    return truncated;
  }

  const repositoryName = gitUrlRepositoryName(truncated);
  if (repositoryName) {
    return repositoryName;
  }

  // If it's not a recognized git URL, return as-is (already truncated)
  return truncated;
}
