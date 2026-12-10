'use client';

import React from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  SignOutUnfinishedError,
  finishConfirmedSignOut,
  retryAfterSeconds,
  revocationOutcome,
  signOutBrowser,
  useBrowserSessionMode,
  withLocalSignOutNotice,
  type BrowserSessionMode,
  type BrowserSignOutOptions,
} from '@/lib/auth/browser-sign-out';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { usePathname } from 'next/navigation';
import { Button } from '@/components/ui/button';

export function stepUpReauthCallbackUrl(pathname: string): string {
  return `/users/sign_in?callbackPath=${encodeURIComponent(pathname || '/admin')}`;
}

/**
 * Resolves the post-sign-in return path for a re-auth control. A caller-supplied
 * `callbackPath` wins only when it is a same-origin absolute path: it must start
 * with a single `/` (never `//`, which browsers treat as protocol-relative).
 * Anything else falls back to the current pathname, then to `/admin`.
 */
export function resolveStepUpCallbackPath(
  callbackPath: string | undefined,
  pathname: string | null | undefined
): string {
  if (
    callbackPath !== undefined &&
    callbackPath.startsWith('/') &&
    !callbackPath.startsWith('//') &&
    !callbackPath.includes('\\')
  ) {
    return callbackPath;
  }
  return pathname !== null && pathname !== undefined && pathname !== '' ? pathname : '/admin';
}

/**
 * The flag an external recovery surface (the UTS secret-CRUD confirmation page) returns
 * to an admin page with when the operator must re-authenticate before continuing: the
 * page scrubs it from the URL on mount and surfaces the sign-in-again control, whose
 * sign-out is what lets the following sign-in run a fresh UTS exchange.
 */
export const REAUTH_REQUIRED_PARAM = 'reauth_required';

export function reauthRequiredFromSearch(search: string): boolean {
  return new URLSearchParams(search).get(REAUTH_REQUIRED_PARAM) === '1';
}

/** `search` without the reauth flag, keeping every other parameter and the fragment. */
export function scrubbedReauthUrl(pathname: string, search: string, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete(REAUTH_REQUIRED_PARAM);
  const rest = params.toString();
  return `${pathname}${rest === '' ? '' : `?${rest}`}${hash}`;
}

/**
 * Ends this browser's session into a fresh sign-in, returning to `callbackPath`
 * when it is a valid same-origin path and otherwise to `pathname`.
 *
 * With `revokeAllBrowsers` (default false) only this browser signs out: other
 * browsers and devices keep their sessions. A caller that needs every browser
 * revoked passes `revokeAllBrowsers: true` explicitly.
 *
 * `nextauth` with `revokeAllBrowsers`: a revocation that answers 2xx with `revoked: true` or `revoked: false` is settled,
 * and only then does this browser sign out. A `revoked: true` whose response already cleared this
 * session's cookies finishes locally instead of asking NextAuth for a second, unbound sign-out. A
 * transport failure, a non-2xx answer, or a 2xx that names neither is unfinished: the server
 * session was not confirmed gone, so neither this browser nor its cookies may be discarded before
 * the operator retries.
 * `uts`: the sign-out itself revokes (every browser, or only this one) and must have the revocation confirmed before it ends this
 * browser's session or leaves the page; an unconfirmed step throws with the page and every cookie
 * in place.
 */
export async function performStepUpReauth(deps: {
  mode: BrowserSessionMode;
  pathname: string;
  /** Same-origin return path after sign-in; validated before use. Defaults to `pathname`. */
  callbackPath?: string;
  /** Revoke every browser session. Defaults to false: only this browser signs out. */
  revokeAllBrowsers?: boolean;
  /** The account this page rendered, when it knows it. */
  expectedUserId?: string;
  revoke: () => Promise<unknown>;
  signOut: (options: BrowserSignOutOptions) => Promise<unknown>;
}): Promise<void> {
  const callbackUrl = stepUpReauthCallbackUrl(
    resolveStepUpCallbackPath(deps.callbackPath, deps.pathname)
  );
  const revokeAllBrowsers = deps.revokeAllBrowsers ?? false;
  const binding = deps.expectedUserId === undefined ? {} : { expectedUserId: deps.expectedUserId };
  if (deps.mode !== 'nextauth') {
    await deps.signOut({ callbackUrl, revokeAllBrowsers, ...binding });
    return;
  }
  if (!revokeAllBrowsers) {
    await deps.signOut({ callbackUrl, ...binding });
    return;
  }
  let revoked: unknown;
  try {
    revoked = await deps.revoke();
  } catch {
    // The revocation never answered, so the server session may still be live. Keep the page,
    // the button and every cookie so the operator can retry from here.
    throw new SignOutUnfinishedError(null);
  }
  // A 2xx naming `revoked: false` proves this cookie had no live session: the sign-out is local
  // only, and the callback says so instead of passing for a confirmed global revocation.
  let localOnly = false;
  let serverClearedSession = false;
  if (revoked instanceof Response) {
    // A scoped browser (409) or any other unconfirmed withdrawal (500, 503, …) must not be
    // followed by a raw sign-out: that would destroy this browser's proof while the account's
    // sessions stay live. The page stays put with its button so the attempt can be repeated.
    if (revoked.status === 409) throw new SignOutUnfinishedError(null);
    if (!revoked.ok) throw new SignOutUnfinishedError(retryAfterSeconds(revoked));
    // A 2xx that names neither outcome (no live session, or a binding for another account) is not
    // a settled revocation either.
    const body: unknown = await revoked.json().catch(() => null);
    const outcome = revocationOutcome(body);
    if (outcome === null) throw new SignOutUnfinishedError(null);
    localOnly = outcome === false;
    // The route expired this session's cookies in the same confirmed response, so a second,
    // unbound NextAuth sign-out could discard whatever a newer sign-in holds.
    serverClearedSession =
      outcome === true && revoked.headers.get('x-kilo-session-cleared') === '1';
  }
  if (serverClearedSession) {
    finishConfirmedSignOut(callbackUrl);
    return;
  }
  await deps.signOut({
    callbackUrl: localOnly ? withLocalSignOutNotice(callbackUrl) : callbackUrl,
    ...(localOnly ? binding : {}),
  });
}

/**
 * MFA step-up binds to the NextAuth session that signed in. A legacy session
 * cannot gain that claim, and the sign-in page redirects already-signed-in
 * users, so the only way forward is a sign-out and a fresh sign-in.
 *
 * By default only this browser signs out (`revokeAllBrowsers: false`), so a
 * routine freshness re-auth does not sign staff out of every browser and
 * device. A security recovery that must end every session passes
 * `revokeAllBrowsers: true` explicitly.
 */
export function StepUpSignInAgainButton({
  size = 'sm',
  className,
  expectedUserId,
  revokeAllBrowsers = false,
  callbackPath,
}: {
  size?: 'sm' | 'default';
  className?: string;
  /** The account this page rendered, so a newer sign-in is refused rather than revoked. */
  expectedUserId?: string;
  /** Revoke every browser session. Defaults to false: only this browser signs out. */
  revokeAllBrowsers?: boolean;
  /** Same-origin return path after sign-in (for example `/admin/secrets?tab=production`). */
  callbackPath?: string;
}) {
  const pathname = usePathname();
  const mode = useBrowserSessionMode();
  const viewer = useBrowserViewer();
  const [isPending, setIsPending] = useState(false);
  // The account this page rendered, pinned at the control's first identity: an explicit prop
  // wins, otherwise the viewer the provider resolved for this page. A later sign-in as another
  // account never rebinds the control, so its sign-out is refused instead of ending the newer one.
  const pinnedUserId = useRef<string | undefined>(expectedUserId);
  useEffect(() => {
    // `kiloUserId` is the canonical Kilo account in both session families; in NextAuth
    // `id` is the OAuth provider's `sub`, which would name no account to the revocation.
    if (pinnedUserId.current === undefined) pinnedUserId.current = viewer.kiloUserId;
  }, [viewer.kiloUserId]);
  // A sign-out started before the provider resolved the account would be unbound, and a newer
  // sign-in since could then be revoked instead. Keep the control closed until it knows one:
  // `status` loading is the session check, `identityPending` the viewer read that follows it.
  const identityPending =
    pinnedUserId.current === undefined && (viewer.status === 'loading' || viewer.identityPending);

  async function handleClick() {
    if (isPending || identityPending) return;
    const renderedUserId = pinnedUserId.current;
    setIsPending(true);
    try {
      await performStepUpReauth({
        mode,
        pathname,
        revokeAllBrowsers,
        ...(callbackPath === undefined ? {} : { callbackPath }),
        ...(renderedUserId === undefined ? {} : { expectedUserId: renderedUserId }),
        revoke: () =>
          fetch('/api/auth/revoke-web-session', {
            method: 'POST',
            ...(renderedUserId === undefined
              ? {}
              : {
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ expectedUserId: renderedUserId }),
                }),
          }),
        signOut: options => signOutBrowser(mode, options),
      });
    } catch {
      // The sign-out did not finish; leave the user on this page with a
      // working button rather than a permanently disabled one.
      setIsPending(false);
    }
  }

  return (
    <Button
      size={size}
      variant="outline"
      className={className}
      onClick={() => void handleClick()}
      disabled={isPending || identityPending}
    >
      {isPending ? 'Signing out...' : 'Sign out and sign in again'}
    </Button>
  );
}
