// Shared fixtures and render helpers for coding-plans-screen.mounted.test.tsx.
// The split keeps the suite under the max-lines budget (same pattern as
// markdown-mermaid.mounted.test-helpers).

import { i18n } from '@/i18n';
import { type CodingPlanSubscription } from '@/lib/billing/coding-plans';
import { formatDate } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';
import { type TestRenderer } from '@/test/renderer';

export function subscription(
  overrides: Partial<CodingPlanSubscription> = {}
): CodingPlanSubscription {
  return {
    id: 'sub-active',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerName: 'MiniMax',
    providerId: 'minimax',
    routeLabel: 'MiniMax via Kilo Gateway',
    features: [],
    canQueryUsage: true,
    hasInstalledByokKey: true,
    status: 'active',
    billingPeriodDays: 30,
    currentPeriodStart: '2026-01-01T00:00:00.000Z',
    currentPeriodEnd: '2026-01-31T00:00:00.000Z',
    creditRenewalAt: '2026-02-20T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    costKiloCredits: 20,
    ...overrides,
  };
}

export function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  const collected: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        collected.push(child);
      } else if (typeof child !== 'number') {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return collected;
}

export function formatTimestamp(value: string): string {
  return formatDate(parseTimestamp(value), i18n.language, { dateStyle: 'medium' });
}
