'use client';

import { useState } from 'react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { Button, type ButtonProps } from '@/components/ui/button';
import { buildEnterpriseSsoHref, buildNormalSignInHref } from '@/lib/auth/sign-in-navigation';

type InviteSignOutButtonProps = {
  callbackPath: string;
  requireSso: boolean;
  /** The account this card rendered, so a newer sign-in is refused rather than revoked. */
  expectedUserId?: string;
  variant?: ButtonProps['variant'];
  disabled?: boolean;
  isSigningOut: boolean;
  onSigningOutChange?: (busy: boolean) => void;
};

export function InviteSignOutButton({
  callbackPath,
  requireSso,
  expectedUserId,
  variant,
  disabled = false,
  isSigningOut,
  onSigningOutChange,
}: InviteSignOutButtonProps) {
  const attemptSignOut = useBrowserSignOut();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const isDisabled = isSigningOut || disabled;

  async function handleSignOut() {
    if (isDisabled) return;
    setSignOutFailed(false);
    try {
      const searchParams = { callbackPath };
      await attemptSignOut({
        callbackUrl: requireSso
          ? buildEnterpriseSsoHref(searchParams)
          : buildNormalSignInHref(searchParams),
        revokeAllBrowsers: false,
        ...(expectedUserId === undefined ? {} : { expectedUserId }),
        onStart: () => onSigningOutChange?.(true),
        onUnfinished: () => {
          onSigningOutChange?.(false);
          setSignOutFailed(true);
        },
      });
    } catch {
      onSigningOutChange?.(false);
      setSignOutFailed(true);
    }
  }

  return (
    <div className="mt-4">
      <p className="mb-3 text-sm text-red-700">This signs you out of Kilo in this browser.</p>
      <Button
        variant={variant}
        onClick={handleSignOut}
        disabled={isDisabled}
        aria-busy={isSigningOut || undefined}
      >
        {isSigningOut
          ? 'Signing out…'
          : requireSso
            ? 'Sign out and sign in with SSO'
            : 'Sign in with another account'}
      </Button>
      {signOutFailed && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          We couldn&apos;t sign you out. Check your connection and try again.
        </p>
      )}
    </div>
  );
}
