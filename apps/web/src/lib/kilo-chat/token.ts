import 'server-only';
import type { User } from '@kilocode/db/schema';
import { KILO_CHAT_USE_SCOPE } from '@kilocode/uts-contracts';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

import { generateApiToken } from '@/lib/auth/kilo-token-signing';

import type { KiloChatTokenResponse } from './token-schema';

const KILO_CHAT_TOKEN_TTL_SECONDS = 60 * 60;
const EVENT_SUBSCRIBE_SCOPE = 'event-service:events.subscribe';

/**
 * The request facts the Web issuance decides on. The auth boundary has already resolved the
 * session, and a UTS token is minted from that live browser authority alone.
 */
export type KiloChatSession = {
  user: { id: string };
  webSessionId?: string;
  utsBrowserSession?: RequestSessionMintSession;
};

export type KiloChatTokenIssuance =
  | { kind: 'issued'; response: KiloChatTokenResponse }
  | {
      kind: 'refused';
      status: 401 | 403 | 503;
      error:
        | 'uts_session_stale'
        | 'uts_session_unscoped'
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

/** Only the authenticated scoped browser session can mint these service tokens. */
async function mintBrowserServiceToken(
  session: KiloChatSession,
  scope: typeof KILO_CHAT_USE_SCOPE | typeof EVENT_SUBSCRIBE_SCOPE
): Promise<KiloChatTokenIssuance> {
  const isChat = scope === KILO_CHAT_USE_SCOPE;
  const unavailable = isChat ? 'kilo_chat_token_unavailable' : 'event_service_token_unavailable';
  const denied = isChat ? 'kilo_chat_token_denied' : 'event_service_token_denied';
  if (session.webSessionId === undefined) return refused(401, 'uts_session_stale');
  // A standalone session signs the viewer in, but carries no scoped mint authority.
  const browser = session.utsBrowserSession;
  if (browser === undefined || browser.generation === null) {
    return refused(401, 'uts_session_unscoped');
  }
  // Another tab is writing this authority. Never mint through the reservation, but don't
  // permanently disable chat for the viewer if the write aborts.
  if (browser.reservationLive) return refused(503, unavailable, 5);
  const mint = await mintFromRequestSession({
    session: browser,
    userId: session.user.id,
    webSessionId: session.webSessionId,
    target: { scope },
    setup: existingBrowserSessionSetup(),
  });
  if (mint.kind === 'invalid_session') return refused(401, 'uts_session_stale');
  if (mint.kind === 'retryable') return refused(503, unavailable, mint.retryAfterSeconds);
  if (mint.kind === 'refused') {
    return mint.reason === 'denied' ? refused(403, denied) : refused(503, unavailable);
  }

  return {
    kind: 'issued',
    response: {
      token: mint.token,
      expiresAt: mint.expiresAt,
      userId: session.user.id,
      issuer: 'uts',
    },
  };
}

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
