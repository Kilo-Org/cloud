'use server';
import 'server-only';

import type { TopUpTransactionLookup } from './session-lookup';
import { fetchTopUpTransactionForStripeSession as lookupTopUpTransactionForStripeSession } from './session-lookup';

export type { TopUpTransactionLookup, TopUpTransactionSummary } from './session-lookup';

export async function fetchTopUpTransactionForStripeSession(
  sessionId: string
): Promise<TopUpTransactionLookup> {
  return await lookupTopUpTransactionForStripeSession(sessionId);
}
