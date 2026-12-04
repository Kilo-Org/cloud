'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { startUtsBrowserSignIn } from '@/lib/auth/uts-browser-start';

/**
 * A button, not a link, that starts the UTS browser sign-in. The app shell renders it: a click
 * navigates the top-level document to the start route, which returns to `callbackPath`.
 */
export function UtsSignInButton({
  callbackPath,
  internal = false,
  sso = false,
  domain = null,
  children,
}: {
  callbackPath: string;
  internal?: boolean;
  sso?: boolean;
  domain?: string | null;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      onClick={() => startUtsBrowserSignIn(callbackPath, { internal, sso, domain })}
    >
      {children}
    </Button>
  );
}
