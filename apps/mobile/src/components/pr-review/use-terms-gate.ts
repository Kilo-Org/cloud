// Shared pre-submit UGC Terms gate for the PR comment composers. The gate runs
// after a submit attempt is admitted and its local validation passes, but
// before the write is dispatched. Cancel/dismiss stays live while only this
// gate is in flight, and locks once the actual write is pending.

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ensureTermsAcceptedOutcome } from '@/components/pr-review/discussion/reply-input';
import { type PrInlineFailure } from '@/lib/pr-review/inline-failure';
import { type SurfaceAttempt } from '@/lib/surface-feedback';

export type TermsGate = Readonly<{
  /** True while the pre-submit Terms gate is the only work in flight. */
  awaitingGate: boolean;
  /** Abandon an in-flight gate attempt (dismissal/cancel). */
  cancelGate: () => void;
  /**
   * Run the Terms gate for an admitted attempt. Returns true only when the
   * attempt still owns the phase and may dispatch the write; returns false
   * when the attempt was dismissed/abandoned or the outcome was reported.
   */
  runGate: (attempt: SurfaceAttempt<PrInlineFailure>) => Promise<boolean>;
}>;

export function useTermsGate(userId: string | undefined): TermsGate {
  const { t } = useTranslation();
  const [awaitingGate, setAwaitingGate] = useState(false);
  // The attempt admitted for a submit whose Terms gate is still running; a
  // dismissal abandons it so the continuation leaves nothing to write.
  const gateAttemptRef = useRef<SurfaceAttempt<PrInlineFailure> | null>(null);

  useEffect(
    () => () => {
      gateAttemptRef.current?.abandon();
      gateAttemptRef.current = null;
    },
    []
  );

  function cancelGate() {
    gateAttemptRef.current?.abandon();
    gateAttemptRef.current = null;
    setAwaitingGate(false);
  }

  async function runGate(attempt: SurfaceAttempt<PrInlineFailure>): Promise<boolean> {
    setAwaitingGate(true);
    gateAttemptRef.current = attempt;
    const outcome = await ensureTermsAcceptedOutcome({ userId });
    if (!attempt.owns()) {
      // Dismissed (or unmounted) while the gate ran: no write may be dispatched.
      if (gateAttemptRef.current === attempt) {
        gateAttemptRef.current = null;
      }
      return false;
    }
    // A newer attempt may own the slot by now (the user cancelled this one and
    // started another while this gate was pending): only the owner clears it.
    if (gateAttemptRef.current === attempt) {
      gateAttemptRef.current = null;
      setAwaitingGate(false);
    }
    if (outcome.kind === 'dismissed') {
      attempt.abandon();
      return false;
    }
    if (outcome.kind === 'outdated') {
      attempt.fail({
        kind: 'bad-request',
        message: t('prReview.discussion.termsOutdatedCopy'),
        announce: 'toast',
      });
      return false;
    }
    return true;
  }

  return { awaitingGate, cancelGate, runGate };
}
