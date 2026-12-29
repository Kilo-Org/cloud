'use client';

import Script from 'next/script';
import { useEffect, useRef, useState } from 'react';
import { preload } from 'react-dom';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';

const telemetryJsUri =
  process.env.NEXT_PUBLIC_STYTCH_PROJECT_ENV === 'test'
    ? 'https://login-test.kilo.ai/telemetry.js'
    : 'https://login.kilo.ai/telemetry.js';

function isSafeRelativeRedirect(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.startsWith('/') &&
    !url.startsWith('//') &&
    !url.startsWith('/\\')
  );
}

export const StytchClient = ({ children }: React.PropsWithChildren) => {
  const [freshTelemetryId, setFreshTelemetryId] = useState<string | null>(null);
  const submittedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!freshTelemetryId || submittedIdRef.current === freshTelemetryId) return;
    submittedIdRef.current = freshTelemetryId;
    let cancelled = false;

    const submit = async () => {
      const searchParams = new URL(window.location.href).searchParams;
      const callbackPath = searchParams.get('callbackPath');
      try {
        const response = await fetch('/api/auth/account-verification', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            telemetryId: freshTelemetryId,
            ...(callbackPath && isValidCallbackPath(callbackPath) ? { callbackPath } : {}),
          }),
        });
        if (cancelled) return;
        if (response.status === 401) {
          window.location.replace('/users/sign_in');
          return;
        }
        if (!response.ok) return;
        const data: unknown = await response.json().catch(() => null);
        const redirectUrl =
          data && typeof data === 'object' && 'redirectUrl' in data
            ? (data as { redirectUrl?: unknown }).redirectUrl
            : undefined;
        if (!isSafeRelativeRedirect(redirectUrl)) return;
        window.location.replace(redirectUrl);
      } catch (error) {
        console.error('Failed to complete account verification:', error);
      }
    };

    void submit();
    return () => {
      cancelled = true;
    };
  }, [freshTelemetryId]);

  if (freshTelemetryId) return <>{children}</>;

  preload(telemetryJsUri, { as: 'script' });

  return (
    <>
      <Script
        id="stytch-telemetry"
        src={telemetryJsUri}
        strategy="afterInteractive"
        onLoad={async () => {
          if (typeof window === 'undefined') return;
          window
            .GetTelemetryID({
              publicToken: process.env.NEXT_PUBLIC_STYTCH_PUBLIC_TOKEN as string,
              submitURL: 'https://auth.kilo.ai/submit',
            })
            .then(setFreshTelemetryId)
            .catch(error => console.error('Failed to get Stytch telemetry ID:', error));
        }}
      />
      {children}
    </>
  );
};

declare global {
  interface Window {
    GetTelemetryID: (options: {
      publicToken: string;
      submitURL?: string;
    }) => Promise<string | null>;
  }
}
