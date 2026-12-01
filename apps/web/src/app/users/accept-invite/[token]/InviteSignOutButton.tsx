'use client';

import { useState } from 'react';
import { signOutBrowser, useBrowserSessionMode } from '@/lib/auth/browser-sign-out';
import { Button } from '@/components/ui/button';
import { buildEnterpriseSsoHref, buildNormalSignInHref } from '@/lib/auth/sign-in-navigation';

type InviteSignOutButtonProps = {
  callbackPath: string;
  requireSso: boolean;
};

export function InviteSignOutButton({ callbackPath, requireSso }: InviteSignOutButtonProps) {
  const mode = useBrowserSessionMode();
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  async function handleSignOut() {
    setIsSigningOut(true);
    setSignOutFailed(false);
    try {
      const searchParams = { callbackPath };
      await signOutBrowser(mode, {
        callbackUrl: requireSso
          ? buildEnterpriseSsoHref(searchParams)
          : buildNormalSignInHref(searchParams),
        revokeAllBrowsers: true,
      });
    } catch {
      setIsSigningOut(false);
      setSignOutFailed(true);
    }
  }

  return (
    <div className="mt-4">
      <p className="mb-3 text-sm text-red-700">This signs you out of Kilo on all browsers.</p>
      <Button onClick={handleSignOut} disabled={isSigningOut} aria-busy={isSigningOut || undefined}>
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
