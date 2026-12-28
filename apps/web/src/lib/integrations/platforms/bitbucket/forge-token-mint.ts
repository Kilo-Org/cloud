import 'server-only';
import { STS_GIT_TOKEN_SERVICE_AUDIENCE } from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { BITBUCKET_REPOSITORIES_READ_SCOPE } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';

const CLOCK_SKEW_SECONDS = 30;

/**
 * The registered origin of the git-token-service resource in the environment the browser session
 * belongs to. A UTS bearer is only ever sent there; null means this environment registers none.
 */
export function forgeTokenServiceOrigin(): string | null {
  const setup = existingBrowserSessionSetup();
  return setup === null
    ? null
    : resourceOriginOf(setup.environment, STS_GIT_TOKEN_SERVICE_AUDIENCE);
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
  utsBrowserSession?: RequestSessionMintSession;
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
    session.utsBrowserSession === undefined ||
    session.headersList?.has('authorization')
  ) {
    return { kind: 'refused' };
  }

  const setup = existingBrowserSessionSetup();
  if (
    setup === null ||
    resourceOriginOf(setup.environment, STS_GIT_TOKEN_SERVICE_AUDIENCE) === null
  ) {
    return { kind: 'refused' };
  }

  // A deferred cache prime must still match the primary's latest pepper.
  if (session.deferred === true) {
    const currentPepper = await readWebSessionPepper(session.userId).catch(() => undefined);
    if (currentPepper !== session.webSessionPepper) return { kind: 'refused' };
  }

  const mint = await mintFromRequestSession({
    session: session.utsBrowserSession,
    userId: session.userId,
    webSessionId: session.webSessionId,
    target: { scope: BITBUCKET_REPOSITORIES_READ_SCOPE, org: organization },
    setup,
    requireSessionDeadline: true,
  });
  if (mint.kind === 'retryable') return { kind: 'retryable' };
  if (
    mint.kind !== 'issued' ||
    mint.claims.iat > Math.floor(Date.now() / 1000) + CLOCK_SKEW_SECONDS
  ) {
    return { kind: 'refused' };
  }
  return { kind: 'issued', token: mint.token };
}
