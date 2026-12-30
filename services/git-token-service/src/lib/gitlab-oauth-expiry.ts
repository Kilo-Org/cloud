export const GITLAB_OAUTH_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export function needsGitLabOAuthRefresh(expiresAt: string | null, nowMs: number): boolean {
  return !expiresAt || new Date(expiresAt).getTime() <= nowMs + GITLAB_OAUTH_REFRESH_BUFFER_MS;
}
