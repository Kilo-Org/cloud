import 'server-only';
import crypto from 'node:crypto';
import { cookies, headers } from 'next/headers';
import type { User } from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import {
  readScopedUtsBrowserSession,
  type ScopedUtsBrowserSession,
} from '@kilocode/web-shared/lib/user/server';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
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
  const { utsSessionId, ...binding } = session;
  return await createSignedToken({
    purpose: APP_SHELL_SESSION_PURPOSE,
    ...binding,
    ...(utsSessionId === null ? {} : { utsSessionId }),
  });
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
  | {
      status: 'active';
      user: User;
      /**
       * Verified browser SSO provenance from a UTS-backed shell session.
       * Undefined for legacy pepper-only sessions; present (possibly empty) for
       * UTS-backed sessions so organization SSO policy is enforced.
       */
      browserSso?: InteractiveOrganizationSsoContext['browserSso'];
    }
  | { status: 'gone' }
  | { status: 'restricted' }
  | { status: 'revoked' };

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
  source?: { browser: ScopedUtsBrowserSession | null } | { cookieHeader: string | null }
): Promise<AppShellUserLookup> {
  let user: User | undefined;
  let browserSso: InteractiveOrganizationSsoContext['browserSso'];
  if (session.utsSessionId === null) {
    user = await findUserById(session.userId);
    if (!user) return { status: 'gone' };
    if (await isAppShellAccountRestricted(user)) return { status: 'restricted' };
  } else {
    const carried =
      source && 'browser' in source
        ? source.browser
        : await readScopedUtsBrowserSession(
            source ? source.cookieHeader : (await headers()).get('cookie')
          );
    if (carried?.sessionId !== session.utsSessionId || carried.userId !== session.userId) {
      return { status: 'revoked' };
    }
    if (carried.status === 'restricted') {
      return session.webSessionBinding === webSessionBinding(carried.webSessionPepper)
        ? { status: 'restricted' }
        : { status: 'revoked' };
    }
    user = carried.user;
    browserSso = {
      ...(carried.ssoSourceOrganizationId === undefined
        ? {}
        : { ssoOrganizationId: carried.ssoSourceOrganizationId }),
      ...(carried.browserSessionSsoOrganization === undefined
        ? {}
        : { workosOrganizationId: carried.browserSessionSsoOrganization }),
    };
  }
  if (session.webSessionBinding !== webSessionBinding(user.web_session_pepper)) {
    return { status: 'revoked' };
  }
  return {
    status: 'active',
    user,
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

/** The shell session named by the request's cookies, when it is valid. */
export async function readAppShellSession(): Promise<AppShellSession | null> {
  const store = await cookies();
  return await verifyAppShellSessionToken(store.get(APP_SHELL_SESSION_COOKIE)?.value);
}

export type ActiveAppShellSession = {
  session: AppShellSession;
  user: User;
  /** Verified browser SSO provenance; undefined for legacy pepper-only sessions. */
  browserSso?: InteractiveOrganizationSsoContext['browserSso'];
};

/** Resolves a shell actor without replacing the shell cookie's authority with a web login. */
export async function readActiveAppShellSession(): Promise<ActiveAppShellSession | null> {
  const session = await readAppShellSession();
  if (!session) return null;
  const lookup = await loadAppShellUser(session);
  return lookup.status === 'active'
    ? {
        session,
        user: lookup.user,
        ...(lookup.browserSso === undefined ? {} : { browserSso: lookup.browserSso }),
      }
    : null;
}

export async function requireAppShellUser(): Promise<User | null> {
  return (await readActiveAppShellSession())?.user ?? null;
}
