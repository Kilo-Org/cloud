'use client';

import { redirect } from 'next/navigation';
import { useEffect } from 'react';
import type { TopUpTransactionSummary } from './actions';
import { fetchTopUpTransactionForStripeSession } from './actions';
import { getRedirectUrl } from './redirect-url';
import BigLoader from '@/components/BigLoader';
import { PageContainer } from '@/components/layouts/PageContainer';

export { getRedirectUrl } from './redirect-url';

const MAX_TRANSACTION_LOOKUP_ATTEMPTS = 15;

export default function TopUpSuccessClient({
  returnUrl,
  initialAttempt = 0,
}: {
  returnUrl: string | null;
  initialAttempt?: number;
}) {
  useEffect(() => {
    let cancelled = false;

    const processPayment = async () => {
      const searchParams = new URLSearchParams(window.location.search);
      if (searchParams.get('origin') === 'extension') {
        return redirect('/sign-in-to-editor?path=profile');
      }
      if (returnUrl) {
        return redirect(getRedirectUrl(undefined, returnUrl));
      }

      const sessionId = searchParams.get('session_id') ?? '';
      const findCreditTransaction = async (
        attempt: number
      ): Promise<TopUpTransactionSummary | undefined> => {
        if (attempt >= MAX_TRANSACTION_LOOKUP_ATTEMPTS || cancelled) return undefined;

        await new Promise(resolve => setTimeout(resolve, attempt * 100));
        if (cancelled) return undefined;

        console.info(`Attempt ${attempt + 1} to fetch credit transaction ID`);
        // A failed round trip leaves the answer unknown, so keep retrying within
        // the same bound instead of stranding the page on the loader.
        const result = await fetchTopUpTransactionForStripeSession(sessionId).catch(() => null);
        if (result?.status === 'found') return result.transaction;
        // The checkout cannot be resolved for this caller, so another attempt
        // repeats the same answer.
        if (result?.status === 'unavailable') return undefined;
        return findCreditTransaction(attempt + 1);
      };

      const creditTransaction = await findCreditTransaction(initialAttempt);
      if (cancelled) return;

      redirect(getRedirectUrl(creditTransaction, null));
    };

    void processPayment();
    return () => {
      cancelled = true;
    };
  }, [returnUrl, initialAttempt]);

  return (
    <PageContainer>
      <div className="flex min-h-screen flex-col items-center justify-center gap-12">
        <BigLoader title="Processing Payment" />
      </div>
    </PageContainer>
  );
}
