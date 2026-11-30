'use client';

import { notFound } from 'next/navigation';
import { useEffect } from 'react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

export default function AutoSignOutPage() {
  if (process.env.NODE_ENV !== 'development') {
    notFound();
  }

  const signOutBrowser = useBrowserSignOut();

  useEffect(() => {
    void signOutBrowser({ callbackUrl: '/profile', revokeAllBrowsers: true });
  }, [signOutBrowser]);

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="text-center">
        <p>Signing out...</p>
      </div>
    </div>
  );
}
