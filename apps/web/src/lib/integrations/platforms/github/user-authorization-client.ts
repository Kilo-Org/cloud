import 'server-only';
import {
  GitHubIdentityConflictError,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { GIT_TOKEN_SERVICE_API_URL, NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { gitTokenServiceAuth } from '../git-token-service-auth';

export type DisconnectBrowserSession = {
  headersList?: Headers;
  scopedUtsBrowserSession?: boolean;
  webSessionId?: string;
  webSessionPepper?: string | null;
};

const scope = 'git-token-service:github-user-authorizations.disconnect';

async function mintDisconnectBearer(
  userId: string,
  session: DisconnectBrowserSession,
  base: URL
): Promise<string> {
  const { headersList, webSessionId, webSessionPepper } = session;
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (
    !setup ||
    base.origin !== resourceOriginOf(setup.environment, 'git-token-service') ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    !headersList ||
    headersList.has('authorization') ||
    webSessionId === undefined ||
    webSessionPepper === undefined
  )
    throw new Error('GitHub disconnect browser authority unavailable');

  const selected = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== userId
  ) {
    throw new Error('GitHub disconnect browser authority unavailable');
  }
  const credential = decodeBrowserSessionCookie(selected.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw new Error('GitHub disconnect browser authority unavailable');
  }
  const mint = await setup.client.mintAccountToken(credential.handle, { scope });
  if (mint.kind !== 'ok') throw new Error('GitHub disconnect token unavailable');
  const claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(mint.value)).data;
  const now = Math.floor(Date.now() / 1000);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== 'git-token-service' ||
    claims.scope !== scope ||
    claims.sub !== userId ||
    claims.sid !== webSessionId ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.iat > now + 30 ||
    claims.exp <= now ||
    claims.exp - claims.iat > 300
  )
    throw new Error('GitHub disconnect token unavailable');
  return mint.value;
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
    const useUts =
      process.env.GITHUB_DISCONNECT_TOKEN_ISSUER === 'uts' &&
      session?.scopedUtsBrowserSession === true;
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
