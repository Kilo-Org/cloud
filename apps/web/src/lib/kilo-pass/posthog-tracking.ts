/**
 * Server-side PostHog tracking for Stripe Kilo Pass purchase completion.
 * Call after the purchase transaction commits.
 */
import 'server-only';

import { captureException } from '@sentry/nextjs';

import {
  ANALYTICS_EVENT_SCHEMAS,
  KILO_PASS_PURCHASE_COMPLETED_EVENT,
  type AnalyticsEventMap,
} from '@kilocode/app-shared/analytics';
import type { KiloPassPurchaseKind } from '@kilocode/app-shared/commerce';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

export type { KiloPassPurchaseKind } from '@kilocode/app-shared/commerce';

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

type AnalyticsIssueNode = {
  path?: readonly unknown[];
  issues?: readonly unknown[];
  errors?: readonly unknown[];
  unionErrors?: readonly unknown[];
};

/** Collects only field paths from schema issues, including nested union arms. */
function collectInvalidFieldPaths(issues: readonly unknown[]): string[] {
  const paths = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const issue = node as AnalyticsIssueNode;
    if (Array.isArray(issue.path)) {
      const joined = issue.path.map(String).join('.');
      if (joined.length > 0) paths.add(joined);
    }
    if (Array.isArray(issue.issues)) walk(issue.issues);
    if (Array.isArray(issue.errors)) walk(issue.errors);
    if (Array.isArray(issue.unionErrors)) walk(issue.unionErrors);
  };

  walk(issues);
  return paths.size > 0 ? [...paths] : ['payload'];
}

/**
 * Shared post-response scheduling for Stripe webhooks.
 */
export { runAfterResponse } from '@/lib/after-response';

export function trackKiloPassPurchaseCompleted(params: TrackKiloPassPurchaseCompletedParams): void {
  const properties: AnalyticsEventMap[typeof KILO_PASS_PURCHASE_COMPLETED_EVENT] = {
    channel: params.channel,
    tier: params.tier,
    cadence: params.cadence,
    purchase_kind: params.purchaseKind,
    amount_paid_usd: params.amountPaidUsd,
    currency: params.currency,
    livemode: params.livemode,
  };

  const parsed = ANALYTICS_EVENT_SCHEMAS[KILO_PASS_PURCHASE_COMPLETED_EVENT].safeParse(properties);
  if (!parsed.success) {
    captureException(new Error('Invalid kilo_pass_purchase_completed analytics payload'), {
      tags: { source: 'posthog_kilo_pass_purchase_completed' },
      extra: {
        invalidFields: collectInvalidFieldPaths(parsed.error.issues),
      },
    });
    return;
  }

  try {
    posthogClient.capture({
      distinctId: params.userId,
      event: KILO_PASS_PURCHASE_COMPLETED_EVENT,
      properties: parsed.data,
    });
  } catch (error) {
    captureException(error, {
      tags: { source: 'posthog_kilo_pass_purchase_completed' },
    });
  }
}
