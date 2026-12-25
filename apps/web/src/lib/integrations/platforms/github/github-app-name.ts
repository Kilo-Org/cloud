import type { GitHubAppType } from './github-app-type';

/** Runtime-neutral so client and server resolve the same app name and link slug. */
export function getGitHubAppName(appType: GitHubAppType): string {
  if (appType === 'lite') {
    return process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME || 'KiloConnect-Lite';
  }
  return process.env.NEXT_PUBLIC_GITHUB_APP_NAME || 'KiloConnect';
}
