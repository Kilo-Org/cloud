import Link from 'next/link';
import React, { type ReactNode } from 'react';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { BlockedNotification } from '@/components/auth/BlockedNotification';
import { SIGNUP_STEP_UP_METHODS_PARAM } from '@/lib/auth/redirect-urls';
import { Button } from '@/components/ui/button';
import {
  canonicalAuthErrorCode,
  classifyAuthError,
} from '@/components/auth/auth-error-classification';

const FLOW_COPY = {
  'sign-in': {
    heading: 'The sign-in did not finish.',
    nonRetryable:
      'Your account is unchanged. This sign-in method cannot continue. Try a different sign-in method, contact your organization admin if your organization requires SSO, or return home.',
    retryable: 'Your account is unchanged. Start the sign-in again to continue.',
    restart: 'Start the sign-in again',
  },
  'sign-up': {
    heading: 'The sign-up did not finish.',
    nonRetryable:
      'Your account is unchanged. This sign-up method cannot continue. Try a different sign-in method, contact your organization admin if your organization requires SSO, or return home.',
    retryable: 'Your account is unchanged. Start the sign-up again to continue.',
    restart: 'Start the sign-up again',
  },
} as const;

/**
 * The error bounce of the UTS sign-in and sign-up entries. A blocked account sees only the blocked
 * notice; every other error keeps its specific guidance and offers a fresh start at `startPath`.
 */
export function AuthFlowErrorCard({
  params,
  flow,
  startPath,
  notice,
}: {
  params: NextAppSearchParams;
  flow: keyof typeof FLOW_COPY;
  startPath: string;
  /** Shown above the error, such as the local-only sign-out notice. */
  notice?: ReactNode;
}) {
  const errorCode = canonicalAuthErrorCode(typeof params.error === 'string' ? params.error : '');
  const stepUpMethods = params[SIGNUP_STEP_UP_METHODS_PARAM];
  const classified = classifyAuthError(errorCode);
  const copy = FLOW_COPY[flow];
  return (
    <AuthPageLayout>
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        {notice}
        {classified.kind === 'blocked' ? (
          <BlockedNotification />
        ) : (
          <>
            {classified.specificGuidance && (
              <AuthErrorNotification
                error={errorCode}
                stepUpMethods={typeof stepUpMethods === 'string' ? stepUpMethods : undefined}
              />
            )}
            <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">
              {copy.heading}
            </h1>
            <p className="text-muted-foreground mb-6 text-sm">
              {classified.retryable ? copy.retryable : copy.nonRetryable}
            </p>
            <div className="flex flex-col items-center gap-3">
              <Button asChild>
                <Link href={startPath}>{classified.retryable ? 'Try again' : copy.restart}</Link>
              </Button>
              <Link className="underline" href="/">
                Return to Kilo
              </Link>
            </div>
          </>
        )}
      </div>
    </AuthPageLayout>
  );
}
