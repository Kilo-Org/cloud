import { describe, expect, test } from '@jest/globals';
import { revenueDashboardStatus } from './revenue-dashboard-status';
import type { RevenueKpiResponse } from '@/lib/revenueKpi';

const emptyResponse: RevenueKpiResponse = {
  data: [],
  multiplierCategories: [],
  firstTopupMultiplierCategories: [],
};
const readyResponse: RevenueKpiResponse = {
  data: [
    {
      transaction_day: '2026-08-11',
      paid_transaction_count: 0,
      paid_total_dollars: 0,
      free_transaction_count: 0,
      free_total_dollars: 0,
      multiplied_transaction_count: 0,
      multiplied_total_dollars: 0,
      unmultiplied_transaction_count: 0,
      unmultiplied_total_dollars: 0,
      collected_service_fee_dollars: 0,
      missed_service_fee_dollars: 0,
      exempted_service_fee_dollars: 0,
      disputed_service_fee_dollars: 0,
      service_fee_charged_count: 0,
      service_fee_missed_count: 0,
      service_fee_exempt_count: 0,
    },
  ],
  multiplierCategories: [],
  firstTopupMultiplierCategories: [],
};

describe('revenueDashboardStatus', () => {
  test('treats an empty daily series as empty, not an error', () => {
    expect(
      revenueDashboardStatus({
        isLoading: false,
        error: null,
        data: emptyResponse,
      })
    ).toBe('empty');
  });

  test('keeps fetch failures as errors', () => {
    expect(
      revenueDashboardStatus({
        isLoading: false,
        error: new Error('Failed to fetch daily revenue statistics'),
        data: undefined,
      })
    ).toBe('error');
  });

  test('treats a missing response without an error as loading', () => {
    expect(
      revenueDashboardStatus({
        isLoading: false,
        error: null,
        data: undefined,
      })
    ).toBe('loading');
  });

  test('is ready when the series has rows', () => {
    expect(
      revenueDashboardStatus({
        isLoading: false,
        error: null,
        data: readyResponse,
      })
    ).toBe('ready');
  });
});
