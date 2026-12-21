'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

/**
 * Signs out only this browser, then continues to `callbackUrl`. A plain link back to the
 * sign-in page bounces a still-signed-in browser straight back to the non-ready approval
 * state, so switching accounts (or re-authenticating without a UTS session reference)
 * must end this browser's session first. Other browsers keep their sessions.
 */
export function PasskeyApprovalSignOutButton({
  callbackUrl,
  expectedUserId,
  label,
}: {
  callbackUrl: string;
  expectedUserId?: string;
  label: string;
}) {
  const signOutBrowser = useBrowserSignOut();
  const [isSigningOut, setIsSigningOut] = useState(false);

  const handleSignOut = () =>
    signOutBrowser({
      callbackUrl,
      revokeAllBrowsers: false,
      ...(expectedUserId === undefined ? {} : { expectedUserId }),
      onStart: () => setIsSigningOut(true),
      onUnfinished: () => setIsSigningOut(false),
    });

  return (
    <div className="mt-4">
      <Button onClick={handleSignOut} disabled={isSigningOut} aria-busy={isSigningOut || undefined}>
        {isSigningOut ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Signing out…
          </>
        ) : (
          label
        )}
      </Button>
    </div>
  );
}
