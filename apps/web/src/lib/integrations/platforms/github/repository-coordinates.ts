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
} from '@kilocode/app-shared/cloud-agent';
import { parseGitHubOwnerRepo } from '@kilocode/worker-utils/git-url';

export {
  GITHUB_OWNER_PATTERN,
  GITHUB_REPOSITORY_PATTERN,
  isGitHubOwnerName,
  isGitHubRepositoryName,
  parseGitHubOwnerRepo,
};
