import 'server-only';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
  resourceOriginOf,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  existingBrowserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { BITBUCKET_REPOSITORIES_READ_SCOPE } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';

const GIT_TOKEN_SERVICE_AUDIENCE = 'git-token-service';
const CLOCK_SKEW_SECONDS = 30;

/**
 * The registered origin of the git-token-service resource in the environment the browser session
 * belongs to. A UTS bearer is only ever sent there; null means this environment registers none.
 */
export function forgeTokenServiceOrigin(): string | null {
  const setup = existingBrowserSessionSetup();
  return setup === null ? null : resourceOriginOf(setup.environment, GIT_TOKEN_SERVICE_AUDIENCE);
}

/**
 * The request facts a browser-originated git-token-service call may mint from. The tRPC context
 * supplies them; a caller with no UTS browser session supplies none of them.
 */
export type ForgeBrowserSession = {
  /** The authenticated user the minted token must name. */
  userId: string;
  headersList?: Headers;
  scopedUtsBrowserSession?: boolean;
  webSessionId?: string;
  webSessionPepper?: string | null;
  /**
   * The mint runs after the response (`after()`): the captured pepper may be stale, so the
   * current pepper is read from the primary and a mismatch or read failure refuses the mint.
   */
  deferred?: boolean;
};

export type ForgeAccountToken =
  | { kind: 'issued'; token: string }
  | { kind: 'refused' }
  | { kind: 'retryable' };

/**
 * The interactive C1 mint of the Bitbucket repository-list scope: the browser session's own
 * `kilo-web` authority mints one organization-bound token, and the answer is checked locally
 * (without verifying its signature) so a wrong mint never leaves this process.
 *
 * `refused` is final for the UTS arm: the request has no live UTS browser session, another user's
 * authority, a stale pepper binding, or the mint named another subject, session or organization.
 * `retryable` is a read or mint that could not answer, never a proof the session ended.
 */
export async function mintForgeAccountToken(
  session: ForgeBrowserSession,
  organizationId: string
): Promise<ForgeAccountToken> {
  // One canonical organization for the mint request and the claim check: the UUID is lowercase
  // everywhere the token, the receiver and the integration read name it.
  const organization = organizationId.toLowerCase();
  if (
    session.scopedUtsBrowserSession !== true ||
    session.webSessionId === undefined ||
    session.webSessionPepper === undefined ||
    !session.headersList ||
    session.headersList.has('authorization')
  ) {
    return { kind: 'refused' };
  }

  const setup = existingBrowserSessionSetup();
  if (setup === null || resourceOriginOf(setup.environment, GIT_TOKEN_SERVICE_AUDIENCE) === null) {
    return { kind: 'refused' };
  }

  const selected = await readBrowserAuthority(
    session.headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (selected.kind === 'unavailable') return { kind: 'retryable' };
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== session.userId
  ) {
    return { kind: 'refused' };
  }

  const credential = decodeBrowserSessionCookie(selected.credential);
  if (!credential) return { kind: 'refused' };
  // A deferred mint (the `after()` cache prime) re-reads the account's current pepper from the
  // primary: sign-out rotates it without ending the UTS handle, so the captured pepper could
  // otherwise still mint after Web revoked every browser session. A read failure refuses too.
  let pepper = session.webSessionPepper;
  if (session.deferred === true) {
    try {
      pepper = await readWebSessionPepper(session.userId);
    } catch {
      return { kind: 'refused' };
    }
  }
  if (!isBrowserSessionBindingCurrent(credential.binding, pepper)) {
    return { kind: 'refused' };
  }

  // The session deadline comes with the mint; without it the caller cannot prove the token does
  // not outlive the session, so the mint is refused rather than trusted.
  const mint = await setup.client.mintAccountTokenWithDeadline(credential.handle, {
    scope: BITBUCKET_REPOSITORIES_READ_SCOPE,
    org: organization,
  });
  if (mint.kind === 'retryable') return { kind: 'retryable' };
  if (mint.kind !== 'ok') return { kind: 'refused' };
  const sessionDeadline = mint.value.sessionDeadline;
  // An issuer rolled back before it sent `session_deadline` omits it; without it the token could
  // outlive the session, so the mint is refused rather than trusted.
  if (sessionDeadline === null) return { kind: 'refused' };

  let claims: UtsAccessTokenClaims | undefined;
  try {
    // UTS answered over its pinned transport; UTS verifies the signature on the account call.
    claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(mint.value.token)).data;
  } catch {
    return { kind: 'refused' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== GIT_TOKEN_SERVICE_AUDIENCE ||
    claims.scope !== BITBUCKET_REPOSITORIES_READ_SCOPE ||
    claims.sub !== session.userId ||
    claims.sid !== session.webSessionId ||
    claims.org !== organization ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.iat > now + CLOCK_SKEW_SECONDS ||
    claims.exp <= now ||
    claims.exp > sessionDeadline
  ) {
    return { kind: 'refused' };
  }

  return { kind: 'issued', token: mint.value.token };
}
