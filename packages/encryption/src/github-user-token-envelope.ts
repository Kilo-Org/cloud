export const GITHUB_USER_TOKEN_ENVELOPE_SCHEME = 'github-user-token-rsa-aes-256-gcm';

export type GitHubUserTokenKind = 'access' | 'refresh' | 'signing_key';
export type GitHubUserTokenAppType = 'standard' | 'lite';

/**
 * Builds the AAD bound to a GitHub user-token envelope. This format is persisted
 * alongside existing ciphertext, so every reader and writer must derive it here.
 */
export function buildGitHubUserTokenAad(
  kiloUserId: string,
  githubAppType: GitHubUserTokenAppType,
  githubUserId: string,
  kind: GitHubUserTokenKind
): string {
  return `github-user-authorization:v1:${kiloUserId}:${githubAppType}:${githubUserId}:${kind}`;
}
