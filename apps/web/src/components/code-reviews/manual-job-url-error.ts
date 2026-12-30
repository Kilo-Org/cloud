import { parseManualReviewUrl, type ManualReviewPlatform } from '@kilocode/app-shared/code-review';

const GITHUB_URL_ERROR =
  'Enter a GitHub pull request URL like https://github.com/owner/repo/pull/123.';
const GITLAB_URL_ERROR =
  'Enter a GitLab merge request URL like https://gitlab.com/group/project/-/merge_requests/123.';

/**
 * The message a manual Code Reviewer job form shows for a URL it cannot start
 * from, or `null` when the URL names a review on the selected platform. A link
 * copied from a review sub-tab (`/pull/123/files`) is accepted: the server
 * re-reads the review from the provider regardless of the trailing segment.
 */
export function getManualJobUrlError(
  value: string,
  platform: ManualReviewPlatform,
  localCodeReviewDevelopmentEnabled: boolean
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return platform === 'gitlab'
      ? 'Enter a GitLab merge request URL.'
      : 'Enter a GitHub pull request URL.';
  }

  const parsed = parseManualReviewUrl(platform, trimmed);
  if (!parsed.ok) {
    switch (parsed.reason) {
      case 'invalid-url':
        return 'Enter a valid URL.';
      case 'insecure-protocol':
        return 'URL must use https.';
      case 'unsupported-protocol':
        return 'URL must use http or https.';
      default:
        return platform === 'gitlab' ? GITLAB_URL_ERROR : GITHUB_URL_ERROR;
    }
  }

  if (
    platform === 'gitlab' &&
    localCodeReviewDevelopmentEnabled &&
    parsed.hostname !== 'gitlab.com'
  ) {
    return 'Local GitLab jobs require a public gitlab.com merge request URL.';
  }

  return null;
}
