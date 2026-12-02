import 'server-only';
import crypto from 'node:crypto';
import { cookies, headers } from 'next/headers';
import type { User } from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import { APP_SHELL_PREFIX } from './shell-paths';

/**
 * The shell session cookie. Its `Path` is the shell prefix, so the browser only
 * presents it to `/app-shell/...` routes: the full web app, the OAuth callbacks
 * and the main tRPC entry point never receive it.
 */
export const APP_SHELL_SESSION_COOKIE = 'kilo_app_shell_session';

/** How long one hand-off keeps the shell open. */
export const APP_SHELL_SESSION_TTL_SECONDS = 60 * 60;

/**
 * A shell credential: the user it names, a digest of that user's
 * `web_session_pepper` when it was minted, and — when the hand-off was minted
 * from a UTS browser session — that session's id. Rotating the pepper (an
 * API-key reset, "sign out everywhere", account recovery) ends every shell
 * credential minted before it, the same way it ends every browser session. The
 * UTS session id lets the next read refuse a credential whose UTS session has
 * ended without a pepper rotation. The cookie carries only the digest because
 * the pepper itself never leaves the server.
 */
export type AppShellSession = {
  userId: string;
  webSessionBinding: string | null;
  utsSessionId: string | null;
};

function webSessionBinding(webSessionPepper: string | null): string | null {
  return webSessionPepper === null
    ? null
    : crypto.createHash('sha256').update(webSessionPepper).digest('base64url');
}

export function bindAppShellSession(
  userId: string,
  webSessionPepper: string | null,
  utsSessionId: string | null = null
): AppShellSession {
  return { userId, webSessionBinding: webSessionBinding(webSessionPepper), utsSessionId };
}

/**
 * Marks a signed token as a shell session. Every signed token in this app
 * shares one key, so the marker is what stops another signed token that names
 * a user, such as the app-shell OAuth flow cookie, from being accepted as a
 * shell session.
 */
const APP_SHELL_SESSION_PURPOSE = 'app-shell-session';

/**
 * The session a signed shell payload names, or null when it is malformed. A
 * payload without the binding was minted before shell credentials were bound
 * to the pepper and is refused; the app opens the shell with a new hand-off.
 * The caller checks the payload's purpose first.
 */
export function parseAppShellSession(payload: Record<string, unknown>): AppShellSession | null {
  const { userId, webSessionBinding: binding, utsSessionId } = payload;
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (binding !== null && typeof binding !== 'string') return null;
  // Absent in shell credentials minted before hand-offs recorded their UTS
  // session; those stay valid on the pepper binding alone until they expire.
  if (utsSessionId !== undefined && utsSessionId !== null && typeof utsSessionId !== 'string') {
    return null;
  }
  return { userId, webSessionBinding: binding, utsSessionId: utsSessionId ?? null };
}

export async function createAppShellSessionToken(session: AppShellSession): Promise<string> {
  return await createSignedToken({ purpose: APP_SHELL_SESSION_PURPOSE, ...session });
}

/**
 * The shell session a token names, or null when it is missing, forged, stale
 * or not a shell session token.
 */
export async function verifyAppShellSessionToken(
  token: string | null | undefined
): Promise<AppShellSession | null> {
  return await verifySignedToken(token ?? null, {
    ttlSeconds: APP_SHELL_SESSION_TTL_SECONDS,
    parse: payload =>
      payload.purpose === APP_SHELL_SESSION_PURPOSE ? parseAppShellSession(payload) : null,
  });
}

export function appShellSessionCookieOptions(): {
  path: string;
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  maxAge: number;
} {
  return {
    path: APP_SHELL_PREFIX,
    httpOnly: true,
    sameSite: 'lax',
    secure: !IS_DEVELOPMENT,
    maxAge: APP_SHELL_SESSION_TTL_SECONDS,
  };
}

/**
 * The account gates the web session path applies to every request: `R0` for an
 * email domain on the blocklist and `R1` for a blocked account. A shell
 * credential outlives the hand-off that minted it, so a block recorded after
 * that hand-off must still end the shell at its next read.
 */
async function isAppShellAccountRestricted(user: User): Promise<boolean> {
  return isBlockedAccount(user) || (await isUserBlacklistedByDomain(user));
}

export type AppShellUserLookup =
  | { status: 'active'; user: User }
  | { status: 'gone' }
  | { status: 'restricted' }
  | { status: 'revoked' };

/**
 * The UTS browser session the request's `kilo-web-session` cookie names, or
 * null when there is no such cookie, it is malformed or repeated, or UTS no
 * longer answers with a live session. `subject` is the account UTS attributes
 * the session to.
 */
export type UtsBrowserSessionRef = { sessionId: string; subject: string };

export async function readRequestUtsBrowserSession(
  cookieHeader: string | null
): Promise<UtsBrowserSessionRef | null> {
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) return null;
  const values = cookieValues(cookieHeader, setup.cookies.session);
  if (values.length !== 1) return null;
  const credential = decodeBrowserSessionCookie(values[0]);
  if (!credential) return null;
  const answer = await setup.client.readSession(credential.handle);
  return answer.kind === 'ok'
    ? { sessionId: answer.value.session_id, subject: answer.value.subject }
    : null;
}

export type AppShellUserLookupOptions = {
  /** The UTS browser session the caller already read for this request. */
  currentUtsSessionId?: string | null;
};

/**
 * The database row a shell credential names, after those gates, the
 * web-session pepper check and — for a credential minted from a UTS browser
 * session — the session the request currently carries. The hand-off, every
 * later read and the OAuth callbacks go through this, so a credential that
 * names a deleted, blocked or blocklisted account, one minted before the
 * pepper last rotated, or one whose UTS session has ended never becomes a user.
 */
export async function loadAppShellUser(
  session: AppShellSession,
  options: AppShellUserLookupOptions = {}
): Promise<AppShellUserLookup> {
  const user = await findUserById(session.userId);
  if (!user) return { status: 'gone' };
  if (await isAppShellAccountRestricted(user)) return { status: 'restricted' };
  if (session.webSessionBinding !== webSessionBinding(user.web_session_pepper)) {
    return { status: 'revoked' };
  }
  if (session.utsSessionId !== null) {
    let current = options.currentUtsSessionId;
    if (current === undefined) {
      const carried = await readRequestUtsBrowserSession((await headers()).get('cookie'));
      if (carried !== null && carried.subject !== session.userId) {
        return { status: 'revoked' };
      }
      current = carried?.sessionId ?? null;
    }
    if (current !== session.utsSessionId) return { status: 'revoked' };
  }
  return { status: 'active', user };
}

/** The shell session named by the request's cookies, when it is valid. */
export async function readAppShellSession(): Promise<AppShellSession | null> {
  const store = await cookies();
  return await verifyAppShellSessionToken(store.get(APP_SHELL_SESSION_COOKIE)?.value);
}

/**
 * The signed-in shell user, or null when there is no valid shell session or the
 * account the session names is gone or restricted. Shell pages never fall back
 * to a full web session.
 */
export async function requireAppShellUser(): Promise<User | null> {
  const session = await readAppShellSession();
  if (!session) return null;
  const lookup = await loadAppShellUser(session);
  return lookup.status === 'active' ? lookup.user : null;
}
