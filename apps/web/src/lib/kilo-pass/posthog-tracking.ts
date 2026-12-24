/**
 * Server-side PostHog tracking for Stripe Kilo Pass purchase completion.
 * Call after the purchase transaction commits.
 */
import 'server-only';

import { captureException } from '@sentry/nextjs';

import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  KILO_PASS_PURCHASE_COMPLETED_EVENT,
  captureCatalogServerEvent,
  type AnalyticsEventMap,
  type KiloPassPurchaseKind,
} from '@kilocode/app-shared/analytics';

export type { KiloPassPurchaseKind };

export type TrackKiloPassPurchaseCompletedParams = {
  distinctId: string;
  userId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  purchaseKind: KiloPassPurchaseKind;
  channel: 'stripe';
  stripeInvoiceId: string;
  amountPaidUsd: number;
  currency: string;
  livemode: boolean;
};

const posthogClient = PostHogClient();

/**
 * Shared post-response scheduling for Stripe webhooks.
 */
export { runAfterResponse } from '@/lib/after-response';

export function trackKiloPassPurchaseCompleted(params: TrackKiloPassPurchaseCompletedParams): void {
  const properties = {
    channel: params.channel,
    tier: params.tier,
    cadence: params.cadence,
    purchase_kind: params.purchaseKind,
    amount_paid_usd: params.amountPaidUsd,
    currency: params.currency,
    livemode: params.livemode,
  } satisfies AnalyticsEventMap[typeof KILO_PASS_PURCHASE_COMPLETED_EVENT];

  try {
    captureCatalogServerEvent(
      posthogClient,
      KILO_PASS_PURCHASE_COMPLETED_EVENT,
      params.userId,
      properties
    );
  } catch (error) {
    captureException(error, {
      tags: { source: 'posthog_kilo_pass_purchase_completed' },
    });
  }
}
