import 'server-only';
import {
  GitHubIdentityConflictError,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';

export async function disconnectStoredGitHubUserAuthorization(
  kiloUserId: string,
  expected: GitHubIdentityPrecondition
): Promise<void> {
  if (!GIT_TOKEN_SERVICE_API_URL) {
    throw new Error('Git token service disconnect is not configured');
  }

  const path = '/internal/github-user-authorizations/disconnect';
  const body = JSON.stringify(expected);
  let response: Response;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(path, kiloUserId, undefined, body);
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${path}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body,
      ...(redirect === undefined ? {} : { redirect }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('GitHub authorization disconnect request failed');
  }

  if (response.status === 409) throw new GitHubIdentityConflictError();
  if (!response.ok) {
    throw new Error(`GitHub authorization disconnect failed (${response.status})`);
  }
}
