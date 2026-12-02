'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

type State =
  | {
      phase:
        | 'ready'
        | 'pending'
        | 'unavailable'
        | 'fresh_sign_in_required'
        | 'different_browser_account';
    }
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
      const outcome = typeof result?.outcome === 'string' ? result.outcome : null;
      const guided =
        outcome === 'guided_proof_verified' || outcome === 'guided_enrollment_completed';
      const signedIn = outcome === 'browser_session_signed_in' || result?.status === 'current';
      if (destination?.origin === window.location.origin) {
        if (response.ok && guided) {
          window.location.assign(destination);
          return;
        }
        if (signedIn || result?.status === 'refused') {
          if (response.ok && signedIn && result?.offerChatGptConnection === true) {
            setState({ phase: 'chatgpt_signed_in', returnUrl: destination.href });
            return;
          }
          window.location.assign(destination);
          return;
        }
      }
      setState({
        phase:
          result?.error === 'different_browser_account'
            ? result.error
            : response.status === 503
              ? 'unavailable'
              : 'fresh_sign_in_required',
      });
    } catch {
      setState({ phase: 'unavailable' });
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
      <h1
        ref={heading}
        tabIndex={phase === 'chatgpt_signed_in' ? -1 : undefined}
        className="text-xl font-semibold"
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
        <Button disabled={phase === 'pending'} onClick={() => void complete()}>
          {phase === 'pending' ? 'Checking this browser…' : 'Continue'}
        </Button>
      ) : phase === 'different_browser_account' ? (
        <>
          <p role="status">
            This browser is still signed in to another account. Sign out before starting a new
            sign-in.
          </p>
          <Button onClick={() => void signOut({ callbackUrl: '/users/sign_in' })}>Sign out</Button>
        </>
      ) : (
        <>
          <p role="status">
            {phase === 'unavailable'
              ? 'Sign-in could not be confirmed. No new session was delivered to this page.'
              : 'This sign-in cannot continue. Start a new sign-in.'}
          </p>
          {phase === 'unavailable' && <Button onClick={() => void complete()}>Try again</Button>}
          <Link href="/users/sign_in">Back to sign-in</Link>
        </>
      )}
    </main>
  );
}
