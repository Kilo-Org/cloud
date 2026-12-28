import { type ComponentProps, createElement } from 'react';
import { vi } from 'vitest';

import {
  type CodingPlanBillingHistoryState,
  type CodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlanDetailView } from './coding-plan-detail-screen';
import { subscription } from './coding-plans-screen.test-helpers';

const HAPPY_USAGE: CodingPlanUsageState = {
  kind: 'ready',
  windows: [
    {
      id: 'five_hour',
      remainingPercent: 62,
      resetsAt: '2026-01-31T18:00:00.000Z',
      period: { unit: 'hour', value: 5 },
    },
  ],
};

const HAPPY_BILLING: CodingPlanBillingHistoryState = {
  kind: 'entries',
  entries: [
    {
      kind: 'credits',
      id: 'entry-1',
      date: '2026-01-15T12:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description: 'Coding Plan credits',
    },
  ],
  hasMore: true,
  loadingMore: false,
  loadMoreError: false,
  retryable: true,
};

type ViewProps = ComponentProps<typeof CodingPlanDetailView>;

export function renderCodingPlanDetailView(overrides: Partial<ViewProps> = {}) {
  return renderWithProviders(
    createElement(CodingPlanDetailView, {
      state: { kind: 'detail', subscription: subscription() },
      detailErrorVariant: 'neutral',
      isPermanentDetailError: false,
      isRetryingDetail: false,
      onRetryDetail: vi.fn<() => void>(),
      usage: HAPPY_USAGE,
      isRetryingUsage: false,
      onRetryUsage: vi.fn<() => void>(),
      billing: HAPPY_BILLING,
      isRetryingBilling: false,
      onRetryBilling: vi.fn<() => void>(),
      onLoadMoreBilling: vi.fn<() => void>(),
      ...overrides,
    })
  );
}
