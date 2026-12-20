/**
 * Repository coordinates: the charset rules GitHub names follow, the parser
 * that turns a stored git URL into `owner`/`repo`, and the checks that every
 * caller applies before those values leave the process.
 *
 * The parsers return `null` for a value outside the charset, so a caller never
 * receives an owner or repo that GitHub could not have issued itself. The
 * charset rules are shared with the Worker through `@kilocode/app-shared/cloud-agent`.
 */
import {
  GITHUB_OWNER_PATTERN,
  GITHUB_REPOSITORY_PATTERN,
  isGitHubOwnerName,
  isGitHubRepositoryName,
  parseGitHubRepositoryUrl,
} from '@kilocode/app-shared/cloud-agent';

export {
  GITHUB_OWNER_PATTERN,
  GITHUB_REPOSITORY_PATTERN,
  isGitHubOwnerName,
  isGitHubRepositoryName,
};

/**
 * Parse a git URL into `{ owner, repo }` when it points at GitHub and both
 * parts stay inside GitHub's name charset. The canonical parser lives in the
 * shared associated-PR contract so every surface accepts the same URL forms.
 */
export function parseGitHubOwnerRepo(url: string): { owner: string; repo: string } | null {
  return parseGitHubRepositoryUrl(url);
}
