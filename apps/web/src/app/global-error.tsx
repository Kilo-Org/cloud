'use client';

import { useEffect } from 'react';
import { SESSION_CHECK_UNAVAILABLE_DIGEST } from '@kilocode/web-shared/lib/uts-bff/session-check';
import { captureBrowserException } from '@/lib/observability/sentry-browser';

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    if (error.digest !== SESSION_CHECK_UNAVAILABLE_DIGEST) {
      captureBrowserException(error);
    }
  }, [error]);
  if (error.digest === SESSION_CHECK_UNAVAILABLE_DIGEST) {
    // The browser session could not be checked: the request is neither signed in nor signed
    // out. Its cookies stay; reloading the same page checks again.
    return (
      <html lang="en">
        <body>
          <h2>We couldn&apos;t check your sign-in</h2>
          <p>Nothing was signed out. Try again in a moment.</p>
          <button type="button" onClick={() => window.location.reload()}>
            Try again
          </button>
        </body>
      </html>
    );
  }
  return (
    <html lang="en">
      <body>
        <h2>Something went wrong</h2>
      </body>
    </html>
  );
}
