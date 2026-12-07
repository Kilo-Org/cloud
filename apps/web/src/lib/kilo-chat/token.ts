import 'server-only';
import type { User } from '@kilocode/db/schema';
import {
  KILO_CHAT_USE_SCOPE,
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import {
  EVENT_SERVICE_AUDIENCE,
  KILO_CHAT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { decodeJwt } from 'jose';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

import { generateApiToken } from '@/lib/auth/kilo-token-signing';

import type { KiloChatTokenResponse } from './token-schema';

const KILO_CHAT_TOKEN_TTL_SECONDS = 60 * 60;
const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');
const EVENT_SUBSCRIBE_SCOPE = 'event-service:events.subscribe';

/**
 * The request facts the Web issuance decides on. The auth boundary has already resolved the
 * session, and a UTS token is minted from that live browser authority alone.
 */
export type KiloChatSession = {
  user: User;
  deviceSessionId?: string;
  browserSessionFamily?: 'uts';
  /**
   * The auth boundary's marker for a *current, scoped* UTS browser authority. A verified
   * standalone UTS session also reports `browserSessionFamily: 'uts'`, so the mint requires this
   * marker (`true`) rather than the family alone.
   */
  scopedUtsBrowserSession?: true;
  webSessionId?: string;
  webSessionPepper?: string | null;
  cookieHeader: string | null;
};

export type KiloChatTokenIssuance =
  | { kind: 'issued'; response: KiloChatTokenResponse }
  | {
      kind: 'refused';
      status: 401 | 403 | 503;
      error:
        | 'uts_session_stale'
        | 'kilo_chat_token_denied'
        | 'kilo_chat_token_unavailable'
        | 'event_service_token_denied'
        | 'event_service_token_unavailable';
      retryAfterSeconds: number | null;
    };

function refused(
  status: 401 | 403 | 503,
  error: Extract<KiloChatTokenIssuance, { kind: 'refused' }>['error'],
  retryAfterSeconds: number | null = null
): KiloChatTokenIssuance {
  return { kind: 'refused', status, error, retryAfterSeconds };
}

function claimsOf(token: string) {
  try {
    // UTS returned this over its pinned transport; the verification below is shape and binding.
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

/**
 * Fail-closed issuance from the request's current scoped browser authority.
 *
 * The request must carry `browserSessionFamily === 'uts'`, a web session id and pepper, and a live
 * `readBrowserAuthority` answer whose family is `uts`, whose subject is the same user, and whose
 * credential binding matches that session.
 * The NextAuth cookie alone is not authority — an
 * authenticated standalone session (including a pasted `Authorization: Bearer` and any other
 * caller without the browser-session facts) is refused `401 uts_session_stale`. This function
 * never mints the legacy token as a fallback, never widens or derives credentials, and treats an
 * unreadable authority, a missing setup, a binding mismatch, an ended session, a retryable mint
 * and every claim mismatch as a refusal.
 */
async function mintBrowserServiceToken(
  session: KiloChatSession,
  scope: typeof KILO_CHAT_USE_SCOPE | typeof EVENT_SUBSCRIBE_SCOPE
): Promise<KiloChatTokenIssuance> {
  const isChat = scope === KILO_CHAT_USE_SCOPE;
  const audience = isChat ? KILO_CHAT_AUDIENCE : EVENT_SERVICE_AUDIENCE;
  const unavailable = isChat ? 'kilo_chat_token_unavailable' : 'event_service_token_unavailable';
  const denied = isChat ? 'kilo_chat_token_denied' : 'event_service_token_denied';
  // `existing`: a live UTS session can still be served, and minted for, while new issuance is off.
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) return refused(503, unavailable);

  if (
    session.browserSessionFamily !== 'uts' ||
    session.webSessionId === undefined ||
    session.webSessionPepper === undefined
  ) {
    return refused(401, 'uts_session_stale');
  }

  const authority = await readBrowserAuthority(session.cookieHeader, SECURE_BROWSER);
  if (authority.kind === 'unavailable') return refused(503, unavailable);
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== session.user.id
  ) {
    return refused(401, 'uts_session_stale');
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (
    credential === null ||
    !isBrowserSessionBindingCurrent(credential.binding, session.webSessionPepper)
  ) {
    return refused(401, 'uts_session_stale');
  }

  const mint = await setup.client.mintAccountToken(credential.handle, { scope });
  if (mint.kind === 'invalid_session') return refused(401, 'uts_session_stale');
  if (mint.kind === 'retryable') {
    return refused(503, unavailable, mint.retryAfterSeconds);
  }
  if (mint.kind !== 'ok') {
    return mint.httpStatus === 403 ? refused(403, denied) : refused(503, unavailable);
  }

  const claims = claimsOf(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== audience ||
    claims.scope !== scope ||
    claims.sid !== session.webSessionId ||
    claims.sub !== session.user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    return refused(503, unavailable);
  }

  return {
    kind: 'issued',
    response: {
      token: mint.value,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      userId: session.user.id,
      issuer: 'uts',
    },
  };
}

/**
 * The one Kilo Chat token issuance: a UTS token of exactly `kilo-chat:chat.use` minted from the
 * request's trusted, current, scoped UTS browser session. The mint never falls back to a legacy
 * token after a refusal.
 */
/**
 * The legacy HS256 mint, byte-identical to the response main has always served: exactly `token`,
 * `expiresAt` and `userId`. Installed mobile clients still take it from `kiloChat.getToken`.
 */
export async function createKiloChatTokenResponse(
  user: User,
  deviceSessionId?: string
): Promise<KiloChatTokenResponse> {
  const token = await generateApiToken(
    user,
    {
      tokenSource: 'kilo-chat',
      ...(deviceSessionId ? { deviceSessionId } : {}),
    },
    { expiresIn: KILO_CHAT_TOKEN_TTL_SECONDS }
  );
  const expiresAt = new Date(Date.now() + KILO_CHAT_TOKEN_TTL_SECONDS * 1000).toISOString();
  return { token, expiresAt, userId: user.id } satisfies KiloChatTokenResponse;
}

export async function issueKiloChatToken(session: KiloChatSession): Promise<KiloChatTokenIssuance> {
  return mintBrowserServiceToken(session, KILO_CHAT_USE_SCOPE);
}

/** The Event subscription credential, minted from the same live browser authority. */
export async function issueKiloChatEventServiceToken(
  session: KiloChatSession
): Promise<KiloChatTokenIssuance> {
  return mintBrowserServiceToken(session, EVENT_SUBSCRIBE_SCOPE);
}
