import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export const CUSTOM_GITHUB_APP_UNSUPPORTED_REASON = 'custom_github_app_unsupported';

export type CustomGitHubAppRefusalEvent =
  | 'cloud_agent.github_branch_head_denied'
  | 'github.account_link_custom_app_denied'
  | 'github.list_branches_custom_app_denied'
  | 'github.list_repositories_custom_app_denied'
  | 'github.refresh_installation_custom_app_denied'
  | 'github.watch_pr_custom_app_denied';

export function logCustomGitHubAppRefusal(event: CustomGitHubAppRefusalEvent): void {
  logExceptInTest(JSON.stringify({ event, reason: CUSTOM_GITHUB_APP_UNSUPPORTED_REASON }));
}
