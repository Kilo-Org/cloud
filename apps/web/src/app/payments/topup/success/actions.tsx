'use server';
import 'server-only';

import { getAndClearPaymentReturnUrl } from '@/lib/payment-return-url';
import type { TopUpTransactionLookup } from './session-lookup';
import { fetchTopUpTransactionForStripeSession as lookupTopUpTransactionForStripeSession } from './session-lookup';

export type { TopUpTransactionLookup, TopUpTransactionSummary } from './session-lookup';

export async function fetchTopUpTransactionForStripeSession(
  sessionId: string
): Promise<TopUpTransactionLookup> {
  return await lookupTopUpTransactionForStripeSession(sessionId);
}

export async function getPaymentReturnUrl(): Promise<string | null> {
  return await getAndClearPaymentReturnUrl();
}
