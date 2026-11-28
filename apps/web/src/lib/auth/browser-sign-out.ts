'use client';

import { createContext, useCallback, useContext } from 'react';
import { signOut } from 'next-auth/react';
import { toast } from 'sonner';

/**
 * The session family of this deployment's browser pages, as the root layout decides it from
 * `UTS_BROWSER_SESSIONS`: `nextauth`, NextAuth's own client as before; `uts`, the session the
 * server decides for either family, which never renews a NextAuth cookie.
 */
export type BrowserSessionMode = 'nextauth' | 'uts';

export const BrowserSessionModeContext = createContext<BrowserSessionMode>('nextauth');

export function useBrowserSessionMode(): BrowserSessionMode {
  return useContext(BrowserSessionModeContext);
}

/** This browser's sign-out is not confirmed: every cookie stays, so repeating it reaches UTS. */
export class SignOutUnfinishedError extends Error {
  constructor(readonly retryAfterSeconds: number | null) {
    super('The sign-out did not finish; try again');
    this.name = 'SignOutUnfinishedError';
  }
}

export type BrowserSignOutOptions = {
  callbackUrl: string;
  /** End every browser session of the account first (`/api/auth/revoke-web-session`). */
  revokeAllBrowsers?: boolean;
};

const REVOKE_PATH = '/api/auth/revoke-web-session';
const END_PATH = '/api/auth/uts/end';

/** The whole seconds of a response's `Retry-After`, or null when it names none. */
export function retryAfterSeconds(response: Response): number | null {
  const value = response.headers.get('retry-after');
  return value !== null && /^\d{1,7}$/.test(value) ? Number(value) : null;
}

/** A POST the server must confirm with a 2xx; anything else leaves the sign-out unfinished. */
async function confirmedPost(path: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(path, { method: 'POST' });
  } catch {
    throw new SignOutUnfinishedError(null);
  }
  if (!response.ok) throw new SignOutUnfinishedError(retryAfterSeconds(response));
}

/**
 * Signs this browser out, then loads `callbackUrl`.
 *
 * `nextauth`: exactly the NextAuth sign-out of before, after the revocation when asked for, which
 * the sign-out follows even when it fails.
 *
 * `uts`: the revocation, when asked for, must succeed first. `/api/auth/uts/end` then ends the
 * browser's UTS session, if it has one, and once UTS confirms expires every session cookie of both
 * families. Either step unconfirmed throws `SignOutUnfinishedError` with every cookie in place, so
 * the browser never leaves as signed out while a session stands.
 */
export async function signOutBrowser(
  mode: BrowserSessionMode,
  { callbackUrl, revokeAllBrowsers = false }: BrowserSignOutOptions
): Promise<void> {
  if (mode === 'nextauth') {
    if (!revokeAllBrowsers) {
      await signOut({ callbackUrl });
      return;
    }
    try {
      await fetch(REVOKE_PATH, { method: 'POST' });
    } finally {
      await signOut({ callbackUrl });
    }
    return;
  }
  if (revokeAllBrowsers) await confirmedPost(REVOKE_PATH);
  await confirmedPost(END_PATH);
  window.location.assign(callbackUrl);
}

/**
 * `signOutBrowser` in this deployment's mode. Resolves true once the browser is on its way to
 * `callbackUrl`, and false when the sign-out did not finish, after a toast that says the sign-out
 * is not confirmed and offers to try again. It claims neither state: a half-finished sign-out may
 * already have revoked the session this browser holds while UTS has not confirmed its end. A
 * NextAuth sign-out never resolves false.
 */
export function useBrowserSignOut(): (options: BrowserSignOutOptions) => Promise<boolean> {
  const mode = useBrowserSessionMode();
  return useCallback(
    async function attempt(options: BrowserSignOutOptions): Promise<boolean> {
      try {
        await signOutBrowser(mode, options);
        return true;
      } catch (error) {
        if (!(error instanceof SignOutUnfinishedError)) throw error;
        toast.error("Sign-out isn't confirmed yet. Try again.", {
          action: { label: 'Try again', onClick: () => void attempt(options) },
        });
        return false;
      }
    },
    [mode]
  );
}
