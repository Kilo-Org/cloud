'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { acceptInviteAction, type AcceptInviteState } from './actions';
import { InviteSignOutButton } from './InviteSignOutButton';

type AcceptInviteConfirmationProps = {
  token: string;
  callbackPath: string;
  userId: string;
  email: string;
};

export function AcceptInviteConfirmation({
  token,
  callbackPath,
  userId,
  email,
}: AcceptInviteConfirmationProps) {
  const [state, formAction, isPending] = useActionState<AcceptInviteState | null, FormData>(
    (previousState, formData) => acceptInviteAction(token, previousState, formData),
    null
  );
  const [isSigningOut, setIsSigningOut] = useState(false);
  const errorHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (state?.status === 'error') errorHeadingRef.current?.focus();
  }, [state]);

  if (state?.status === 'error') {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div
          className="max-w-md rounded-lg border border-red-200 bg-red-50 p-6 text-center"
          role="alert"
        >
          <h1
            ref={errorHeadingRef}
            tabIndex={-1}
            className="mb-2 text-lg font-semibold text-red-800 focus:outline-none"
          >
            {state.requiresSso ? 'Organization SSO required' : 'Invitation Error'}
          </h1>
          <p className="text-red-600">
            {state.requiresSso
              ? 'Sign out and sign in through your organization SSO to accept this invitation.'
              : 'Unable to find or process the invitation. It may have expired or already been used.'}
          </p>
          <InviteSignOutButton
            callbackPath={callbackPath}
            requireSso={state.requiresSso}
            expectedUserId={state.userId}
            isSigningOut={isSigningOut}
            onSigningOutChange={setIsSigningOut}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="max-w-md rounded-lg border p-6 text-center">
        <h1 className="mb-2 text-lg font-semibold">Accept organization invitation</h1>
        <p className="mb-4 text-sm">
          You are signed in as <span className="font-medium">{email}</span>. Accepting will add this
          account to the organization.
        </p>
        <form action={formAction}>
          <Button
            type="submit"
            disabled={isPending || isSigningOut}
            aria-busy={isPending || isSigningOut || undefined}
          >
            {isPending ? 'Accepting…' : 'Accept invitation'}
          </Button>
        </form>
        <InviteSignOutButton
          callbackPath={callbackPath}
          requireSso={false}
          expectedUserId={userId}
          variant="secondary"
          disabled={isPending}
          isSigningOut={isSigningOut}
          onSigningOutChange={setIsSigningOut}
        />
      </div>
    </div>
  );
}
