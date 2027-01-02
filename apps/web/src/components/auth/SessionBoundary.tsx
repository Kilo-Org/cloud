'use client';

import { useEffect, type PropsWithChildren } from 'react';
import { toast } from 'sonner';
import { useUtsBrowserStatus } from './uts-browser-status-context';

/**
 * Replaces the page tree once this tab's session ended, so cached queries, seeded client state
 * and server-rendered props cannot stay visible to the next browser user. The plain anchor forces
 * a full document navigation that clears in-memory state and the router cache.
 */
export function SessionBoundary({ children }: PropsWithChildren) {
  const status = useUtsBrowserStatus();
  useEffect(() => {
    if (status?.sessionEnded === true) toast.dismiss();
  }, [status?.sessionEnded]);
  if (status?.sessionEnded === true) {
    return (
      <main className="bg-background text-foreground flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <p>You have been signed out.</p>
        {/* oxlint-disable-next-line @next/next/no-html-link-for-pages -- Full document navigation clears in-memory state and the router cache. */}
        <a href="/users/sign_in" className="text-primary font-medium underline">
          Sign in again
        </a>
      </main>
    );
  }
  return <>{children}</>;
}
