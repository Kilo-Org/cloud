'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

type State =
  | { phase: 'ready' | 'pending' | 'fresh_sign_in_required' | 'different_browser_account' }
  | { phase: 'unavailable'; retryAfterSeconds?: number }
  | { phase: 'chatgpt_signed_in'; returnUrl: string };

export default function FinishLegacySignInPage() {
  const [state, setState] = useState<State>({ phase: 'ready' });
  const { phase } = state;
  const inFlight = useRef(false);
  const signOut = useBrowserSignOut();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (phase === 'chatgpt_signed_in') heading.current?.focus();
  }, [phase]);

  async function complete() {
    if (inFlight.current || (phase !== 'ready' && phase !== 'unavailable')) return;
    inFlight.current = true;
    setState({ phase: 'pending' });
    try {
      const [attempt, duplicate] = new URL(window.location.href).searchParams.getAll('attempt');
      if (attempt === undefined || duplicate !== undefined) {
        setState({ phase: 'fresh_sign_in_required' });
        return;
      }
      const query = new URLSearchParams({ attempt });
      const response = await fetch(`/api/auth/uts/legacy-complete?${query}`, {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
      });
      const result = (await response.json().catch(() => null)) as {
        status?: unknown;
        outcome?: unknown;
        error?: unknown;
        location?: unknown;
        offerChatGptConnection?: unknown;
      } | null;
      const destination =
        typeof result?.location === 'string'
          ? URL.parse(result.location, window.location.origin)
          : null;
      const signedIn =
        result?.outcome === 'browser_session_signed_in' || result?.status === 'current';
      if (
        destination?.origin === window.location.origin &&
        (signedIn || result?.status === 'refused')
      ) {
        if (response.ok && signedIn && result?.offerChatGptConnection === true) {
          setState({ phase: 'chatgpt_signed_in', returnUrl: destination.href });
          return;
        }
        window.location.assign(destination);
        return;
      }
      const retryAfterHeader = response.headers.get('retry-after');
      const retryAfterSeconds =
        retryAfterHeader !== null && /^\d+$/.test(retryAfterHeader)
          ? Number(retryAfterHeader)
          : undefined;
      if (result?.error === 'different_browser_account') {
        setState({ phase: 'different_browser_account' });
      } else if (response.status === 503) {
        setState({ phase: 'unavailable', retryAfterSeconds });
      } else {
        setState({ phase: 'fresh_sign_in_required' });
      }
    } catch {
      setState({ phase: 'unavailable' });
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <AuthPageLayout>
      <div className="mx-auto flex w-full max-w-md flex-col gap-4">
        <h1
          ref={heading}
          tabIndex={phase === 'chatgpt_signed_in' ? -1 : undefined}
          className="text-foreground text-xl font-semibold"
        >
          {phase === 'chatgpt_signed_in' ? 'Signed in with ChatGPT' : 'Finish signing in'}
        </h1>
        {phase === 'chatgpt_signed_in' ? (
          <>
            <p className="text-muted-foreground text-sm">
              Connecting ChatGPT for model usage is optional and requires a separate authorization.
            </p>
            <Button asChild>
              <a href={state.returnUrl}>Continue</a>
            </Button>
            <Button asChild variant="outline">
              <Link href="/byok">Open BYOK settings</Link>
            </Button>
          </>
        ) : phase === 'ready' || phase === 'pending' ? (
          <>
            <p className="text-muted-foreground text-sm">
              {phase === 'pending'
                ? 'Checking this browser…'
                : 'Confirm this browser to finish signing in.'}
            </p>
            <Button disabled={phase === 'pending'} onClick={() => void complete()}>
              {phase === 'pending' ? 'Checking this browser…' : 'Continue'}
            </Button>
          </>
        ) : phase === 'different_browser_account' ? (
          <>
            <div
              role="status"
              className="border-border bg-card text-foreground rounded-md border p-3 text-sm"
            >
              This browser is still signed in to another account. Sign out before starting a new
              sign-in.
            </div>
            <Button onClick={() => void signOut({ callbackUrl: '/users/sign_in' })}>
              Sign out
            </Button>
          </>
        ) : phase === 'unavailable' ? (
          <>
            <div
              role="status"
              className="border-border bg-card text-foreground rounded-md border p-3 text-sm"
            >
              Sign-in could not be confirmed. No new session was delivered to this page.
            </div>
            {state.retryAfterSeconds !== undefined && (
              <p className="text-muted-foreground text-sm">
                {state.retryAfterSeconds === 1
                  ? 'Wait 1 second, then try again.'
                  : `Wait ${state.retryAfterSeconds} seconds, then try again.`}
              </p>
            )}
            <Button onClick={() => void complete()}>Try again</Button>
            <Button asChild variant="outline">
              <Link href="/users/sign_in">Back to sign-in</Link>
            </Button>
          </>
        ) : (
          <>
            <div
              role="status"
              className="border-border bg-card text-foreground rounded-md border p-3 text-sm"
            >
              This sign-in cannot continue. Start a new sign-in.
            </div>
            <Button asChild>
              <Link href="/users/sign_in">Start a new sign-in</Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/users/sign_in">Back to sign-in</Link>
            </Button>
          </>
        )}
      </div>
    </AuthPageLayout>
  );
}
