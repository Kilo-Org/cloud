import { type Href } from 'expo-router';

import { encodeRouteSegment } from '@/lib/route-params';

/**
 * The receipt screen for one moderation report. Shared so the confirmation's
 * toast action and any deep link name the same route.
 */
export function reportReceiptRoute(receiptId: string): Href {
  return `/(app)/report-receipt/${encodeRouteSegment(receiptId)}` as Href;
}
