'use client';

import React from 'react';
import { useState } from 'react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { usePinnedViewerUserId } from '@/components/auth/UtsSessionProvider';
import { usePathname } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { utsStartHref } from '@/lib/auth/uts-start-path';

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
 * MFA step-up binds to the NextAuth session that signed in. A legacy session
 * cannot gain that claim, and the sign-in page redirects already-signed-in
 * users, so the only way forward is a sign-out and a fresh sign-in.
 *
 * By default only this browser signs out (`revokeAllBrowsers: false`), so a
 * routine freshness re-auth does not sign staff out of every browser and
 * device. A security recovery that must end every session passes
 * `revokeAllBrowsers: true` explicitly.
 *
 * The sign-out is the shared browser sign-out: it keeps the page, the control and every cookie
 * until the server confirms the revocation, and its toast offers the retry (resuming a UTS commit
 * from its receipt) or says the sign-in changed.
 */
export function StepUpSignInAgainButton({
  size = 'sm',
  className,
  expectedUserId,
  revokeAllBrowsers = false,
  callbackPath,
  utsRecovery = false,
}: {
  size?: 'sm' | 'default';
  className?: string;
  /** The account this page rendered, so a newer sign-in is refused rather than revoked. */
  expectedUserId?: string;
  /** Revoke every browser session. Defaults to false: only this browser signs out. */
  revokeAllBrowsers?: boolean;
  /** Same-origin return path after sign-in (for example `/admin/secrets?tab=production`). */
  callbackPath?: string;
  /** A UTS recovery return, whose admin destination is validated by the UTS start route. */
  utsRecovery?: boolean;
}) {
  const pathname = usePathname();
  const signOut = useBrowserSignOut();
  const [isPending, setIsPending] = useState(false);
  // A sign-out started before the provider resolved the account would be unbound, and a newer
  // sign-in since could then be revoked instead, so the control stays closed until it knows one.
  const { pinnedUserId, identityPending } = usePinnedViewerUserId(expectedUserId);

  function handleClick() {
    if (isPending || identityPending) return;
    const returnPath = resolveStepUpCallbackPath(callbackPath, pathname);
    void signOut({
      callbackUrl: utsRecovery
        ? utsStartHref({ callbackPath: returnPath })
        : stepUpReauthCallbackUrl(returnPath),
      revokeAllBrowsers,
      ...(pinnedUserId === undefined ? {} : { expectedUserId: pinnedUserId }),
      onStart: () => setIsPending(true),
      // The sign-out did not finish; leave the user on this page with a working button.
      onUnfinished: () => setIsPending(false),
    });
  }

  return (
    <Button
      size={size}
      variant="outline"
      className={className}
      onClick={handleClick}
      disabled={isPending || identityPending}
    >
      {isPending ? 'Signing out...' : 'Sign out and sign in again'}
    </Button>
  );
}
