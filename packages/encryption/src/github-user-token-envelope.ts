/**
 * The persisted scheme and AAD contract for `user_github_app_tokens` GitHub
 * user-token envelopes. Both the web writers and git-token-service readers bind
 * the row's `github_app_type`; the AAD template is a stored format and must not
 * change without a migration path for existing rows.
 */
export const GITHUB_USER_TOKEN_ENVELOPE_SCHEME = 'github-user-token-rsa-aes-256-gcm';

export type GitHubUserTokenKind = 'access' | 'refresh' | 'signing_key';

export type GitHubUserTokenAppType = 'standard' | 'lite';

export type GitHubUserTokenAadInput = {
  kiloUserId: string;
  githubAppType: GitHubUserTokenAppType;
  githubUserId: string;
  kind: GitHubUserTokenKind;
};

export function buildGitHubUserTokenAad(input: GitHubUserTokenAadInput): string {
  return `github-user-authorization:v1:${input.kiloUserId}:${input.githubAppType}:${input.githubUserId}:${input.kind}`;
}
