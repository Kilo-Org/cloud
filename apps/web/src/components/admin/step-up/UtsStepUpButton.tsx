'use client';

import React, { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { UTS_PASSKEY_STEP_UP_PATH } from '@kilocode/uts-contracts';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { StepUpSignInAgainButton, resolveStepUpCallbackPath } from './StepUpSignInAgainButton';

/** One `/admin` page path, or an exact `/admin` path with a query or fragment. */
const ADMIN_RETURN_PATH = /^\/admin(?:\/|\?|#|$)/;
const MAX_RETURN_PATH_LENGTH = 2048;
/** The Web session id the issuer page and its verification are bound to (a UUID). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Builds the UTS passkey step-up URL for a same-origin `/admin` return path.
 * Non-admin or ambiguous paths fall back to `/admin` so the URL can never carry an open redirect.
 */
export function buildUtsPasskeyStepUpUrl(
  issuer: string,
  returnPath: string,
  sessionId?: string
): string {
  const adminPath =
    returnPath.length <= MAX_RETURN_PATH_LENGTH &&
    ADMIN_RETURN_PATH.test(returnPath) &&
    !returnPath.includes('//') &&
    !returnPath.includes('@') &&
    !returnPath.includes('\\')
      ? returnPath
      : '/admin';
  const query = new URLSearchParams({ return_to: adminPath });
  if (sessionId !== undefined && SESSION_ID.test(sessionId)) {
    query.set('session_id', sessionId);
  }
  return `${issuer.replace(/\/$/, '')}${UTS_PASSKEY_STEP_UP_PATH}?${query.toString()}`;
}

export function currentAdminReturnPath(pathname?: string | null): string {
  if (typeof window !== 'undefined') {
    const path = `${window.location.pathname}${window.location.search}`;
    if (ADMIN_RETURN_PATH.test(path)) return path;
  }
  return resolveStepUpCallbackPath(undefined, pathname);
}

export function navigateToUtsStepUp(url: string): void {
  window.location.assign(url);
}

/**
 * Verifies a UTS browser session with a fresh passkey directly on UTS (preserving the current
 * session, no sign-out loop). Falls back to `StepUpSignInAgainButton` only when UTS already
 * requested full re-authentication (`?reauth_required=1`) or the status confirms the session is
 * not a handle-backed UTS session. While the status loads the control waits, and a failed status
 * read offers a retry of the read: neither may sign a UTS session out.
 */
export function UtsStepUpButton({
  size = 'sm',
  className,
  callbackPath,
  forceSignInAgain = false,
  label = 'Verify with passkey',
  verifyHint,
}: {
  size?: 'sm' | 'default';
  className?: string;
  callbackPath?: string;
  forceSignInAgain?: boolean;
  label?: string;
  verifyHint?: string;
}) {
  const trpc = useTRPC();
  const pathname = usePathname();
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [redirectError, setRedirectError] = useState<string | null>(null);
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setIsRedirecting(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
  const statusQuery = useQuery({
    ...trpc.stepUp.getStatus.queryOptions(),
    enabled: !forceSignInAgain,
    staleTime: 0,
  });
  const signInAgain = (
    <StepUpSignInAgainButton
      size={size}
      className={className}
      revokeAllBrowsers={false}
      callbackPath={callbackPath}
    />
  );
  if (forceSignInAgain) return signInAgain;

  if (statusQuery.data === undefined) {
    return statusQuery.isError ? (
      <div className="flex flex-col gap-1.5">
        <Button
          type="button"
          size={size}
          variant="outline"
          className={className}
          disabled={statusQuery.isFetching}
          onClick={() => void statusQuery.refetch()}
        >
          {statusQuery.isFetching ? 'Checking...' : 'Retry status check'}
        </Button>
        <p className="text-xs text-destructive" role="alert">
          Could not check verification status. Try again.
        </p>
      </div>
    ) : (
      <Button type="button" size={size} className={className} disabled>
        Checking verification...
      </Button>
    );
  }

  const utsStepUp = statusQuery.data.utsStepUp ?? null;
  if (utsStepUp !== null) {
    const returnPath = callbackPath ?? currentAdminReturnPath(pathname);
    return (
      <div className="flex flex-col gap-1.5">
        {verifyHint ? <p className="text-xs font-medium">{verifyHint}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size={size}
            className={className}
            disabled={isRedirecting}
            onClick={() => {
              setRedirectError(null);
              setIsRedirecting(true);
              try {
                navigateToUtsStepUp(
                  buildUtsPasskeyStepUpUrl(utsStepUp.issuer, returnPath, utsStepUp.sessionId)
                );
              } catch {
                setIsRedirecting(false);
                setRedirectError('Could not open passkey verification. Try again.');
              }
            }}
          >
            {isRedirecting ? 'Redirecting...' : label}
          </Button>
          <StepUpSignInAgainButton
            size={size}
            revokeAllBrowsers={false}
            callbackPath={callbackPath}
          />
        </div>
        {redirectError ? (
          <p className="text-xs text-destructive" role="alert">
            {redirectError}
          </p>
        ) : null}
      </div>
    );
  }

  return signInAgain;
}
