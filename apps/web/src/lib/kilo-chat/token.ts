import 'server-only';
import type { User } from '@kilocode/db/schema';
import {
  KILO_CHAT_USE_SCOPE,
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { KILO_CHAT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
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

/** What a deployment's Chat mint can always promise to issue (the Event hint and the page hint). */
export type KiloChatTokenIssuer = 'legacy' | 'uts';

/**
 * The Chat token selector. `legacy-and-uts-additive` is the default-off additive mode, named like
 * the Web and Gateway bearer selector: it adds UTS without changing legacy admission.
 */
export type KiloChatTokenMode = KiloChatTokenIssuer | 'legacy-and-uts-additive';

/**
 * The one switch. Only the exact `uts` and `legacy-and-uts-additive` literals move the issuer;
 * unset, empty and every other value keep the legacy HS256 mint this endpoint has always served.
 *
 * `uts` is the strict merged mode: it sends every request to UTS, so an admitted legacy browser
 * gets `401 uts_session_stale`. Never activate it. `legacy-and-uts-additive` is the M247-style
 * additive mode: an admitted legacy browser stays legacy, and only a trusted, current, scoped UTS
 * browser authority takes the existing UTS arm.
 */
export function kiloChatTokenMode(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): KiloChatTokenMode {
  const value = runtime.KILO_CHAT_TOKEN_ISSUER;
  if (value === 'uts') return 'uts';
  if (value === 'legacy-and-uts-additive') return 'legacy-and-uts-additive';
  return 'legacy';
}

/**
 * The issuer this deployment tells clients it can always issue. Additive mode keeps an admitted
 * legacy browser on legacy, so a legacy Event token is still shareable with Chat there.
 */
export function kiloChatTokenIssuer(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): KiloChatTokenIssuer {
  return kiloChatTokenMode(runtime) === 'uts' ? 'uts' : 'legacy';
}

/**
 * The legacy HS256 mint, byte-identical to the response main has always served: exactly `token`,
 * `expiresAt` and `userId`. This is what the Web REST route returns while the switch is off and
 * what the mobile `kiloChat.getToken` procedure returns at every flag value, so neither grows an
 * `issuer` member. Only the new Event result and the new UTS Chat result name their issuer.
 */
export async function createKiloChatTokenResponse(user: User): Promise<KiloChatTokenResponse> {
  const token = await generateApiToken(
    user,
    { tokenSource: 'kilo-chat' },
    { expiresIn: KILO_CHAT_TOKEN_TTL_SECONDS }
  );
  const expiresAt = new Date(Date.now() + KILO_CHAT_TOKEN_TTL_SECONDS * 1000).toISOString();
  return { token, expiresAt, userId: user.id } satisfies KiloChatTokenResponse;
}

/**
 * The Event service's legacy credential. The Event reader still takes only the legacy HS256
 * token, so this mint stays available whatever `KILO_CHAT_TOKEN_ISSUER` selects for Chat. It
 * reports what the Chat mint currently issues so the browser can share this one legacy mint
 * with Chat only while Chat is also legacy.
 */
export async function createKiloChatEventServiceTokenResponse(
  user: User
): Promise<KiloChatTokenResponse> {
  const response = await createKiloChatTokenResponse(user);
  // The Event result is a new wire shape, so it names both facts explicitly: the token it carries
  // (`issuer`) and what the Chat mint would issue in this deployment (`chatIssuer`).
  return { ...response, issuer: 'legacy', chatIssuer: kiloChatTokenIssuer() };
}

/**
 * The request facts the Web REST issuance decides on. The route hands the session its own auth
 * boundary resolved, so the UTS arm can never take a bearer's subject for a browser session.
 * The mobile `kiloChat.getToken` procedure does not use this path; it stays legacy.
 */
export type KiloChatSession = {
  user: User;
  browserSessionFamily?: 'uts';
  /**
   * The auth boundary's marker for a *current, scoped* UTS browser authority. A verified
   * standalone UTS session also reports `browserSessionFamily: 'uts'`, so additive mode needs
   * this marker (`true`) and must not rely on the family alone; strict `uts` does not read it.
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
      error: 'uts_session_stale' | 'kilo_chat_token_denied' | 'kilo_chat_token_unavailable';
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
 * The UTS arm's deliberate fail-closed scope, unchanged by the issuer switch itself:
 *
 * A Chat UTS token exists only for a request that carries the *current* scoped browser authority
 * of this account: `browserSessionFamily === 'uts'`, a web session id and pepper, and a live
 * `readBrowserAuthority` answer whose family is `uts`, whose subject is the same user, and whose
 * credential binding matches that session. The NextAuth cookie alone is not authority — an
 * authenticated standalone session (including a pasted `Authorization: Bearer` and any other
 * caller without the browser-session facts) is refused `401 uts_session_stale`. This function
 * never mints the legacy token as a fallback, never widens or derives credentials, and treats an
 * unreadable authority, a missing setup, a binding mismatch, an ended session, a retryable mint
 * and every claim mismatch as the refusals above. Changing that boundary is a security decision,
 * not a Chat issuer change.
 */
async function mintUtsKiloChatToken(session: KiloChatSession): Promise<KiloChatTokenIssuance> {
  // `existing`: a live UTS session can still be served, and minted for, while new issuance is off.
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  // The switch is on but this deployment has no browser-session setup: fail closed, never mint
  // the legacy token in its place.
  if (setup === null) return refused(503, 'kilo_chat_token_unavailable');

  if (
    session.browserSessionFamily !== 'uts' ||
    session.webSessionId === undefined ||
    session.webSessionPepper === undefined
  ) {
    return refused(401, 'uts_session_stale');
  }

  const authority = await readBrowserAuthority(session.cookieHeader, SECURE_BROWSER);
  if (authority.kind === 'unavailable') return refused(503, 'kilo_chat_token_unavailable');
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

  const mint = await setup.client.mintAccountToken(credential.handle, {
    scope: KILO_CHAT_USE_SCOPE,
  });
  if (mint.kind === 'invalid_session') return refused(401, 'uts_session_stale');
  if (mint.kind === 'retryable') {
    return refused(503, 'kilo_chat_token_unavailable', mint.retryAfterSeconds);
  }
  if (mint.kind !== 'ok') {
    return mint.httpStatus === 403
      ? refused(403, 'kilo_chat_token_denied')
      : refused(503, 'kilo_chat_token_unavailable');
  }

  const claims = claimsOf(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== KILO_CHAT_AUDIENCE ||
    claims.scope !== KILO_CHAT_USE_SCOPE ||
    claims.sid !== session.webSessionId ||
    claims.sub !== session.user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    return refused(503, 'kilo_chat_token_unavailable');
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
 * The one Kilo Chat token issuance: legacy while the switch is off; in strict `uts`, a UTS token
 * of exactly `kilo-chat:chat.use` for every request; in additive mode, legacy for an admitted
 * legacy browser and UTS only for a request the auth boundary resolved to the trusted, current,
 * scoped UTS browser session. The UTS arm never falls back to the legacy token after a refusal,
 * and additive mode never sends a legacy browser to UTS.
 */
export async function issueKiloChatToken(session: KiloChatSession): Promise<KiloChatTokenIssuance> {
  const mode = kiloChatTokenMode();
  const useUts =
    mode === 'uts' ||
    // Additive mode: only a request the auth boundary resolved to the trusted, current, scoped
    // UTS browser session takes UTS. `browserSessionFamily` alone is not enough: a verified
    // standalone UTS session also reports `uts`, and it keeps today's legacy mint.
    (mode === 'legacy-and-uts-additive' &&
      session.browserSessionFamily === 'uts' &&
      session.scopedUtsBrowserSession === true);
  if (useUts) return mintUtsKiloChatToken(session);
  return { kind: 'issued', response: await createKiloChatTokenResponse(session.user) };
}
