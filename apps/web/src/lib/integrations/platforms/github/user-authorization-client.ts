import 'server-only';
import {
  GitHubIdentityConflictError,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

import { STS_GIT_TOKEN_SERVICE_AUDIENCE } from '@kilocode/sts-contracts';
import {
  GITHUB_USER_DISCONNECT_SCOPE,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { gitTokenServiceAuth } from '../git-token-service-auth';

export type DisconnectBrowserSession = {
  headersList?: Headers;
  scopedUtsBrowserSession?: boolean;
  webSessionId?: string;
  utsBrowserSession?: RequestSessionMintSession;
};

async function mintDisconnectBearer(
  userId: string,
  session: DisconnectBrowserSession,
  base: URL
): Promise<string> {
  const { webSessionId, utsBrowserSession } = session;
  const setup = existingBrowserSessionSetup();
  if (
    !setup ||
    base.origin !== resourceOriginOf(setup.environment, STS_GIT_TOKEN_SERVICE_AUDIENCE) ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    webSessionId === undefined ||
    utsBrowserSession === undefined ||
    session.headersList?.has('authorization')
  )
    throw new Error('GitHub disconnect browser authority unavailable');

  const mint = await mintFromRequestSession({
    session: utsBrowserSession,
    userId,
    webSessionId,
    target: { scope: GITHUB_USER_DISCONNECT_SCOPE },
    setup,
  });
  if (mint.kind !== 'issued') throw new Error('GitHub disconnect token unavailable');
  const { iat, exp } = mint.claims;
  const maxLifetimeSeconds = utsScopeEntry(GITHUB_USER_DISCONNECT_SCOPE)?.maxLifetimeSeconds;
  if (
    maxLifetimeSeconds === undefined ||
    iat > Math.floor(Date.now() / 1000) + 30 ||
    exp - iat > maxLifetimeSeconds
  ) {
    throw new Error('GitHub disconnect token unavailable');
  }
  return mint.token;
}

export async function disconnectStoredGitHubUserAuthorization(
  kiloUserId: string,
  expected: GitHubIdentityPrecondition,
  session?: DisconnectBrowserSession
): Promise<void> {
  if (!GIT_TOKEN_SERVICE_API_URL) {
    throw new Error('Git token service disconnect is not configured');
  }

  const path = '/internal/github-user-authorizations/disconnect';
  const body = JSON.stringify(expected);
  let response: Response;
  try {
    const useUts = session?.scopedUtsBrowserSession === true;
    const bearer = useUts
      ? await mintDisconnectBearer(kiloUserId, session, new URL(GIT_TOKEN_SERVICE_API_URL))
      : undefined;
    const { headers, redirect } = await gitTokenServiceAuth(
      path,
      kiloUserId,
      undefined,
      body,
      bearer
    );
    response = await fetch(
      useUts ? new URL(path, GIT_TOKEN_SERVICE_API_URL) : `${GIT_TOKEN_SERVICE_API_URL}${path}`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body,
        ...(redirect === undefined ? {} : { redirect }),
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
