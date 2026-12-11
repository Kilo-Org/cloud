import 'server-only';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  existingBrowserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { AccountTokenTarget } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';

/**
 * The BFF's one credential mint for a signed-in browser session (G4-07a/07b): the exact scope,
 * from the session the request carries, and the organization only for an organization scope.
 * The route has already authorized the caller; this only decides whether a live UTS session of
 * that same account can mint the scope, and refuses — never falls back to a legacy credential.
 */

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');
/** A retry that costs no user action: the next request may mint again. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;

export type BrowserResourceTokenMint =
  | { kind: 'issued'; token: string; expiresAt: string }
  | {
      kind: 'refused';
      reason: 'no_session' | 'unavailable' | 'denied' | 'invalid_request';
      /** UTS's stable error code when it named one, else a local one. */
      error: string;
      retryAfterSeconds: number | null;
    };

function refused(
  reason: Extract<BrowserResourceTokenMint, { kind: 'refused' }>['reason'],
  error: string,
  retryAfterSeconds: number | null = null
): BrowserResourceTokenMint {
  return { kind: 'refused', reason, error, retryAfterSeconds };
}

function claimsOf(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

export async function mintBrowserResourceToken(
  input: AccountTokenTarget & {
    user: { id: string };
    /** The account's authenticated browser session; the minted token must name it in `sid`. */
    webSessionId: string | undefined;
    cookieHeader: string | null;
  }
): Promise<BrowserResourceTokenMint> {
  const { user, webSessionId, cookieHeader, ...target } = input;
  // `existing`: a live session can be served while new browser sign-in issuance is off.
  const setup = existingBrowserSessionSetup();
  if (setup === null) {
    return refused('unavailable', 'resource_token_unavailable', DEFAULT_RETRY_AFTER_SECONDS);
  }

  const authority = await readBrowserAuthority(cookieHeader, SECURE_BROWSER);
  if (authority.kind === 'unavailable') {
    return refused('unavailable', 'resource_token_unavailable', DEFAULT_RETRY_AFTER_SECONDS);
  }
  if (
    webSessionId === undefined ||
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== user.id
  ) {
    return refused('no_session', 'uts_session_stale');
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (credential === null) return refused('no_session', 'uts_session_stale');

  const minted = await setup.client.mintAccountTokenWithDeadline(credential.handle, target);
  if (minted.kind === 'invalid_session') return refused('no_session', 'uts_session_stale');
  if (minted.kind === 'retryable') {
    return refused('unavailable', 'resource_token_unavailable', minted.retryAfterSeconds);
  }
  if (minted.kind !== 'ok') {
    if (minted.httpStatus === 403) {
      return refused('denied', minted.error ?? 'resource_token_denied');
    }
    if (minted.httpStatus === 400) {
      return refused('invalid_request', minted.error ?? 'invalid_scope');
    }
    return refused('unavailable', 'resource_token_unavailable', DEFAULT_RETRY_AFTER_SECONDS);
  }

  const claims = claimsOf(minted.value.token);
  if (claims !== undefined && claims.sid !== webSessionId) {
    return refused('no_session', 'uts_session_stale');
  }
  // A rolled-back issuer that omits `session_deadline` gives no bound on the token's lifetime, so
  // this mint refuses rather than trusting the session's own expiry alone.
  const sessionDeadline = minted.value.sessionDeadline;
  if (sessionDeadline === null) {
    return refused('unavailable', 'resource_token_unavailable', DEFAULT_RETRY_AFTER_SECONDS);
  }
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== audienceOfScope(input.scope) ||
    claims.scope !== input.scope ||
    claims.sub !== user.id ||
    claims.sid !== webSessionId ||
    claims.org !== input.org ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.exp > sessionDeadline
  ) {
    return refused('unavailable', 'resource_token_unavailable', DEFAULT_RETRY_AFTER_SECONDS);
  }

  return {
    kind: 'issued',
    token: minted.value.token,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
  };
}
