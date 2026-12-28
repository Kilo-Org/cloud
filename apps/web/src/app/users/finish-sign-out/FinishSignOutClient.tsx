'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { finishPendingBrowserEnd, SignOutUnfinishedError } from '@/lib/auth/browser-sign-out';

type State =
  | { phase: 'finishing' }
  | {
      phase: 'unfinished';
      retryAfterSeconds: number | null;
      resume: (() => Promise<void>) | undefined;
    }
  | { phase: 'refused' };

/**
 * Finishes the sign-out this browser still owes, once on mount, then leaves for `callbackUrl`. A
 * browser that owes none (another tab already finished it) leaves for the same page without
 * ending anything. An unfinished attempt stays here with a retry and never returns to the start
 * route on its own, which would only send this browser back here.
 *
 * Each mount owns one abort signal for every attempt it makes, its retries' pinned receipts
 * included. Unmounting aborts it, so a reply that lands afterwards neither navigates nor sets
 * state; a remount (Strict Mode's included) starts afresh with its own signal.
 */
export function FinishSignOutClient({ callbackUrl }: { callbackUrl: string }) {
  const [state, setState] = useState<State>({ phase: 'finishing' });
  const mountSignal = useRef<AbortSignal | null>(null);
  const inFlight = useRef(false);

  const finish = useCallback(
    async (resume?: () => Promise<void>) => {
      const signal = mountSignal.current;
      if (signal === null || signal.aborted || inFlight.current) return;
      inFlight.current = true;
      setState({ phase: 'finishing' });
      try {
        if (resume !== undefined) {
          await resume();
          return;
        }
        const outcome = await finishPendingBrowserEnd(callbackUrl, signal);
        if (signal.aborted) return;
        if (outcome === 'nothing_pending') window.location.assign(callbackUrl);
        else if (outcome === 'refused') setState({ phase: 'refused' });
      } catch (error) {
        if (signal.aborted) return;
        // Any other failure is unconfirmed too: a retry prepares again, bound to the pending end.
        const unfinished = error instanceof SignOutUnfinishedError ? error : undefined;
        setState({
          phase: 'unfinished',
          retryAfterSeconds: unfinished?.retryAfterSeconds ?? null,
          resume: unfinished?.resume,
        });
      } finally {
        // An aborted mount's attempt leaves the flag to the mount that replaced it.
        if (!signal.aborted) inFlight.current = false;
      }
    },
    [callbackUrl]
  );

  useEffect(() => {
    const controller = new AbortController();
    mountSignal.current = controller.signal;
    inFlight.current = false;
    void finish();
    return () => controller.abort();
  }, [finish]);

  return (
    <AuthPageLayout>
      <div className="mx-auto flex w-full max-w-md flex-col gap-4">
        <h1 className="text-foreground text-xl font-semibold">
          {state.phase === 'finishing'
            ? 'Finishing sign-out'
            : state.phase === 'unfinished'
              ? 'Could not finish signing out'
              : 'This sign-out cannot finish here'}
        </h1>
        {state.phase === 'finishing' ? (
          <p role="status" className="text-muted-foreground text-sm">
            Finishing the sign-out this browser started…
          </p>
        ) : state.phase === 'unfinished' ? (
          <>
            <div
              role="status"
              className="border-border bg-card text-foreground rounded-md border p-3 text-sm"
            >
              This browser must finish signing out before it can sign in again.
            </div>
            {state.retryAfterSeconds !== null && (
              <p className="text-muted-foreground text-sm">
                {state.retryAfterSeconds === 1
                  ? 'Wait 1 second, then try again.'
                  : `Wait ${state.retryAfterSeconds} seconds, then try again.`}
              </p>
            )}
            <Button onClick={() => void finish(state.resume)}>Try again</Button>
            <Button asChild variant="outline">
              <Link href="/">Return to Kilo</Link>
            </Button>
          </>
        ) : (
          <>
            <div
              role="status"
              className="border-border bg-card text-foreground rounded-md border p-3 text-sm"
            >
              Kilo could not finish this browser&apos;s sign-out from this page. Close this page,
              then sign in again from Kilo.
            </div>
            <Button asChild>
              <Link href="/">Return to Kilo</Link>
            </Button>
          </>
        )}
      </div>
    </AuthPageLayout>
  );
}
