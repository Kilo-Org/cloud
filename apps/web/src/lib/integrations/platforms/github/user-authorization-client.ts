import 'server-only';
import {
  GitHubIdentityConflictError,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { generateBoundedInternalServiceToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';

export async function disconnectStoredGitHubUserAuthorization(
  kiloUserId: string,
  expected: GitHubIdentityPrecondition
): Promise<void> {
  if (!GIT_TOKEN_SERVICE_API_URL) {
    throw new Error('Git token service disconnect is not configured');
  }

  const token = await generateBoundedInternalServiceToken(kiloUserId, {
    audience: GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
    expiresIn: TOKEN_EXPIRY.fiveMinutes,
  });
  let response: Response;
  try {
    response = await fetch(
      `${GIT_TOKEN_SERVICE_API_URL}/internal/github-user-authorizations/disconnect`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(expected),
        signal: AbortSignal.timeout(30_000),
      }
    );
  } catch {
    throw new Error('GitHub authorization disconnect request failed');
  }

  if (response.status === 409) throw new GitHubIdentityConflictError();
  if (!response.ok) {
    throw new Error(`GitHub authorization disconnect failed (${response.status})`);
  }
}
