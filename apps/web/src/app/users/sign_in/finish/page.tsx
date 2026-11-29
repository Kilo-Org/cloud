'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

type State =
  | 'ready'
  | 'pending'
  | 'unavailable'
  | 'fresh_sign_in_required'
  | 'different_browser_account';

export default function FinishLegacySignInPage() {
  const [state, setState] = useState<State>('ready');
  const inFlight = useRef(false);
  const signOut = useBrowserSignOut();

  async function complete() {
    if (inFlight.current || (state !== 'ready' && state !== 'unavailable')) return;
    inFlight.current = true;
    setState('pending');
    try {
      const [attempt, duplicate] = new URL(window.location.href).searchParams.getAll('attempt');
      if (attempt === undefined || duplicate !== undefined) {
        setState('fresh_sign_in_required');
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
      } | null;
      const destination =
        typeof result?.location === 'string'
          ? URL.parse(result.location, window.location.origin)
          : null;
      if (
        destination?.origin === window.location.origin &&
        (result?.outcome === 'browser_session_signed_in' ||
          result?.status === 'current' ||
          result?.status === 'refused')
      ) {
        window.location.assign(destination);
        return;
      }
      setState(
        result?.error === 'different_browser_account'
          ? result.error
          : response.status === 503
            ? 'unavailable'
            : 'fresh_sign_in_required'
      );
    } catch {
      setState('unavailable');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
      <h1 className="text-xl font-semibold">Finish signing in</h1>
      {state === 'ready' || state === 'pending' ? (
        <Button disabled={state === 'pending'} onClick={() => void complete()}>
          {state === 'pending' ? 'Checking this browser…' : 'Continue'}
        </Button>
      ) : state === 'different_browser_account' ? (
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
            {state === 'unavailable'
              ? 'Sign-in could not be confirmed. No new session was delivered to this page.'
              : 'This sign-in cannot continue. Start a new sign-in.'}
          </p>
          {state === 'unavailable' && <Button onClick={() => void complete()}>Try again</Button>}
          <Link href="/users/sign_in">Back to sign-in</Link>
        </>
      )}
    </main>
  );
}
