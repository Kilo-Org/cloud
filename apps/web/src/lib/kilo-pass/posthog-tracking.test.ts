import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { trackKiloPassPurchaseCompleted as trackKiloPassPurchaseCompletedType } from './posthog-tracking';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

jest.mock('@kilocode/web-shared/lib/posthog', () => {
  const mockCapture = jest.fn();
  return {
    __esModule: true,
    default: jest.fn(() => ({ capture: mockCapture })),
    mockCapture,
  };
});

jest.mock('@sentry/nextjs', () => {
  const mockCaptureException = jest.fn();
  return {
    captureException: mockCaptureException,
    mockCaptureException,
  };
});

jest.mock('next/server', () => ({
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  IS_IN_AUTOMATED_TEST: true,
}));

let trackKiloPassPurchaseCompleted: typeof trackKiloPassPurchaseCompletedType;

const posthogMock: { mockCapture: jest.Mock } = jest.requireMock(
  '@kilocode/web-shared/lib/posthog'
);
const sentryMock: { mockCaptureException: jest.Mock } = jest.requireMock('@sentry/nextjs');
const { mockCapture } = posthogMock;
const { mockCaptureException } = sentryMock;

beforeAll(async () => {
  ({ trackKiloPassPurchaseCompleted } = await import('./posthog-tracking'));
});

describe('Kilo Pass PostHog tracking', () => {
  beforeEach(() => {
    mockCapture.mockReset();
    mockCaptureException.mockReset();
  });

  it('captures stripe purchase completed with snake_case wire properties', () => {
    trackKiloPassPurchaseCompleted({
      channel: 'stripe',
      distinctId: 'canary-email@example.test',
      userId: 'user-456',
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Yearly,
      purchaseKind: 'renewal',
      stripeInvoiceId: 'in_canary_invoice',
      amountPaidUsd: 19,
      currency: 'usd',
      livemode: true,
    });

    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: 'user-456',
      event: 'kilo_pass_purchase_completed',
      properties: {
        channel: 'stripe',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        purchase_kind: 'renewal',
        amount_paid_usd: 19,
        currency: 'usd',
        livemode: true,
      },
    });
  });

  it('drops invalid payloads and reports only field paths to Sentry', () => {
    const invalidCurrency = 'NOT-A-CURRENCY-CANARY';
    trackKiloPassPurchaseCompleted({
      channel: 'stripe',
      distinctId: 'canary-email@example.test',
      userId: 'user-789',
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Monthly,
      purchaseKind: 'renewal',
      stripeInvoiceId: 'in_canary_invoice_789',
      amountPaidUsd: -5,
      currency: invalidCurrency,
      livemode: true,
    });

    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(mockCaptureException.mock.calls);
    expect(serialized).toContain('currency');
    expect(serialized).toContain('amount_paid_usd');
    expect(serialized).not.toContain(invalidCurrency);
    expect(serialized).not.toContain('canary-email@example.test');
    expect(serialized).not.toContain('in_canary_invoice_789');
  });

  it('does not leak PII canaries into analytics or error payloads', () => {
    const emailCanary = 'canary-email@example.test';
    const accountCanary = 'canary-account-123';
    const invoiceCanary = 'canary-invoice-456';
    const error = new Error('capture failed');
    mockCapture.mockImplementation(() => {
      throw error;
    });

    expect(() =>
      trackKiloPassPurchaseCompleted({
        channel: 'stripe',
        distinctId: emailCanary,
        userId: accountCanary,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        purchaseKind: 'upgrade',
        stripeInvoiceId: invoiceCanary,
        amountPaidUsd: 49,
        currency: 'usd',
        livemode: true,
      })
    ).not.toThrow();

    const captureCall = mockCapture.mock.calls[0]?.[0] as
      | { properties?: Record<string, unknown> }
      | undefined;
    const serializedProperties = JSON.stringify(captureCall?.properties);
    const serializedSentry = JSON.stringify(mockCaptureException.mock.calls);
    for (const canary of [emailCanary, accountCanary, invoiceCanary]) {
      expect(serializedProperties).not.toContain(canary);
      expect(serializedSentry).not.toContain(canary);
    }
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(emailCanary);
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(invoiceCanary);

    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({ distinctId: accountCanary })
    );
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'posthog_kilo_pass_purchase_completed' },
    });
  });
});
