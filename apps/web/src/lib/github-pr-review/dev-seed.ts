import 'server-only';

import { storeGitHubIdentity } from '@/lib/integrations/platforms/github/identity-store';
import { getGitHubUserAuthorizationStatus } from '@/lib/integrations/platforms/github/user-authorization';
// Single source of truth for the envelope scheme, active key, and AAD. Reusing
// the production helper guarantees the seeded row stays decryptable by
// git-token-service even if the scheme/AAD ever changes.
import { encryptUserGithubTokenEnvelope } from '@/lib/integrations/platforms/github/user-token-envelope';

// The dev seed writes a far-future expiry so E2E never hits a "token expired"
// branch while the suite is running. YEAR 9999 is the same convention the
// schema fixtures use for non-expiring credentials.
const FAR_FUTURE_ISO = '9999-12-31T23:59:59.000Z';

export type SeedUserGithubTokenResult = {
  upserted: boolean;
  githubLogin: string;
};

/**
 * Dev-only helper. Encrypts the supplied FAKE token with the same public-key
 * envelope the real OAuth callback uses, then upserts a `standard`
 * `user_github_app_tokens` row keyed on `kiloUserId`. The same `token` is
 * used for both access and refresh — a fake token only needs to authenticate
 * against the local mock GitHub server.
 *
 * The single-source-of-truth: this is the path the dev E2E suite relies on to
 * skip the real OAuth round-trip.
 */
export async function seedUserGithubToken(input: {
  kiloUserId: string;
  token: string;
  githubLogin: string;
  githubUserId: string;
}): Promise<SeedUserGithubTokenResult> {
  const values = {
    kilo_user_id: input.kiloUserId,
    github_app_type: 'standard' as const,
    credential_source: 'github_app' as const,
    github_user_id: input.githubUserId,
    github_login: input.githubLogin,
    access_token_encrypted: await encryptUserGithubTokenEnvelope(input.token, {
      kiloUserId: input.kiloUserId,
      githubUserId: input.githubUserId,
      githubAppType: 'standard',
      tokenType: 'access',
    }),
    access_token_expires_at: FAR_FUTURE_ISO,
    refresh_token_encrypted: await encryptUserGithubTokenEnvelope(input.token, {
      kiloUserId: input.kiloUserId,
      githubUserId: input.githubUserId,
      githubAppType: 'standard',
      tokenType: 'refresh',
    }),
    refresh_token_expires_at: FAR_FUTURE_ISO,
    revoked_at: null,
    revocation_reason: null,
  };

  const expected = await getGitHubUserAuthorizationStatus(input.kiloUserId);
  const stored = await storeGitHubIdentity(values, expected);

  return {
    upserted: stored.status === 'connected',
    githubLogin: input.githubLogin,
  };
}
