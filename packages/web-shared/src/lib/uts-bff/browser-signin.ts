import 'server-only';

import {
  hasScopedUtsBrowserCookie,
  hasUtsSessionCookie,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  hasBrowserBinding,
  readBrowserAuthority,
  isBrowserStartRecovery,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionSetup,
  readBrowserSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';

/**
 * The browser sign-in surface. `UTS_BROWSER_SESSIONS=on` selects UTS for every browser the
 * deployment serves; where it is off, the NextAuth sign-in and session stay exactly as before.
 */

/**
 * What a browser's sign-in entry asks for. One union, so a caller can never hold two contradictory
 * answers about the same browser.
 */
export type SignInEntry = { surface: 'uts'; alreadySignedIn: boolean } | { surface: 'nextauth' };

/** Whether this deployment serves browser sign-in on UTS at all. */
export function servesUtsBrowserSignIn(): boolean {
  return utsBrowserSessionEnvironment() !== null;
}

/**
 * Whether the scoped authority cookie resolves to the UTS family on the server. The authority
 * cookie name is shared with the legacy NextAuth publication, so the family of the verified
 * authority decides. A binding whose credential cookie was lost is still read: the row names the
 * family even when the credential is missing. An unavailable or unbound read is not UTS (fail
 * toward the legacy path).
 */
async function verifiedScopedUtsBrowser(cookieHeader: string | null): Promise<boolean> {
  if (!hasScopedUtsBrowserCookie(cookieHeader) && !hasBrowserBinding(cookieHeader)) return false;
  const environment = utsBrowserSessionEnvironment();
  if (environment === null) return false;
  const selected: BrowserAuthorityRead = await readBrowserAuthority(
    cookieHeader,
    environment !== 'development'
  );
  switch (selected.kind) {
    case 'current':
    case 'recoverable':
    case 'missing_credential':
      return selected.authority.family === 'uts';
    case 'ended':
      return isBrowserStartRecovery(selected.authority, 'uts');
    case 'unbound':
    case 'initial':
    case 'unavailable':
      return false;
  }
}

/**
 * Whether a bare `kilo-web-session` cookie names an existing UTS session. Presence alone is not a
 * binding: only a positive session read (the issuer holds a row for the handle) binds. An ended,
 * absent, malformed or unavailable read is not.
 */
async function bareUtsSessionExists(cookieHeader: string | null): Promise<boolean> {
  const setup = browserSessionSetup();
  if (setup === null) return false;
  const read = await readBrowserSession(setup, cookieHeader);
  return read.status === 'active';
}

/**
 * Whether the browser is bound to the UTS family: a scoped authority whose verified family is
 * `uts` (live, ended, expired or missing credential), or a bare session cookie that resolves to a
 * real UTS handle. The scoped cookie name is shared with legacy NextAuth publications, so only the
 * read family can decide; a dummy bare cookie resolves to nothing and is unbound.
 */
export async function hasVerifiedUtsBrowser(cookieHeader: string | null): Promise<boolean> {
  if (await verifiedScopedUtsBrowser(cookieHeader)) return true;
  return hasUtsSessionCookie(cookieHeader) && (await bareUtsSessionExists(cookieHeader));
}

/**
 * Which page this browser gets. Where the deployment does not serve UTS browser sessions, the
 * NextAuth sign-in form stays. `optIn` (`?uts=1`) skips the redirect for a browser that is already
 * signed in, so an explicit reauth still renders the UTS entry.
 */
export async function utsSignInEntry(
  cookieHeader: string | null,
  optIn = false
): Promise<SignInEntry> {
  if (!servesUtsBrowserSignIn()) return { surface: 'nextauth' };
  return {
    surface: 'uts',
    alreadySignedIn: !optIn && (await hasVerifiedUtsBrowser(cookieHeader)),
  };
}
