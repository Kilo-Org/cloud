import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  useOrganizationSeatUsage,
  useOrganizationTrial,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import { ErrorCard } from '../ErrorCard';
import { SeatUsageCard } from './SeatUsageCard';

jest.mock('@/app/api/organizations/hooks');
jest.mock('@/components/organizations/OrganizationContext', () => ({
  useIsKiloAdmin: () => false,
  useUserOrganizationRole: () => 'member',
}));

Object.assign(globalThis, { React });

const orgQuery = jest.mocked(useOrganizationWithMembers);
const seatQuery = jest.mocked(useOrganizationSeatUsage);
const trialQuery = jest.mocked(useOrganizationTrial);

const orgRefetch = jest.fn();
const seatRefetch = jest.fn();
const trialRefetch = jest.fn();

const org = {
  id: 'org_123',
  require_seats: true,
  settings: {
    suppress_trial_messaging: false,
    is_sales_demo: false,
  },
};

function mockQueries(overrides?: {
  orgError?: unknown;
  seatError?: unknown;
  trialError?: unknown;
  trialStatus?: string;
  requireSeats?: boolean;
  suppressTrialMessaging?: boolean;
  isSalesDemo?: boolean;
}) {
  orgQuery.mockReturnValue({
    data: {
      ...org,
      require_seats: overrides?.requireSeats ?? org.require_seats,
      settings: {
        suppress_trial_messaging: overrides?.suppressTrialMessaging ?? false,
        is_sales_demo: overrides?.isSalesDemo ?? false,
      },
    },
    isLoading: false,
    error: overrides?.orgError ?? null,
    refetch: orgRefetch,
  } as never);
  seatQuery.mockReturnValue({
    data: { usedSeats: 2, totalSeats: 5 },
    isLoading: false,
    error: overrides?.seatError ?? null,
    refetch: seatRefetch,
  } as never);
  trialQuery.mockReturnValue({
    data: overrides?.trialError ? undefined : { status: overrides?.trialStatus ?? 'subscribed' },
    isLoading: false,
    isError: Boolean(overrides?.trialError),
    error: overrides?.trialError ?? null,
    refetch: trialRefetch,
  } as never);
}

type CardElement = React.ReactElement<{
  error?: unknown;
  onRetry?: () => void;
}>;

function renderCard(): CardElement | null {
  return SeatUsageCard({ organizationId: 'org_123' }) as CardElement | null;
}

beforeEach(() => {
  mockQueries();
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('SeatUsageCard', () => {
  it('surfaces the trial status error instead of an opaque message', () => {
    mockQueries({ trialError: new Error('Trial status unavailable') });

    const element = renderCard();
    if (!element) throw new Error('Expected SeatUsageCard to render an ErrorCard');

    expect(element.props.error).toBeInstanceOf(Error);
    expect((element.props.error as Error).message).toBe('Trial status unavailable');
  });

  it('refetches seats, org, and trial status when retrying a trial error', () => {
    mockQueries({ trialError: new Error('Trial status unavailable') });

    const element = renderCard();
    element?.props.onRetry?.();

    expect(seatRefetch).toHaveBeenCalledTimes(1);
    expect(orgRefetch).toHaveBeenCalledTimes(1);
    expect(trialRefetch).toHaveBeenCalledTimes(1);
  });

  it('refetches trial status when retrying a seat usage error', () => {
    mockQueries({ seatError: new Error('Seats unavailable') });

    const element = renderCard();
    expect(element?.props.error).toBeInstanceOf(Error);
    element?.props.onRetry?.();

    expect(seatRefetch).toHaveBeenCalledTimes(1);
    expect(orgRefetch).toHaveBeenCalledTimes(1);
    expect(trialRefetch).toHaveBeenCalledTimes(1);
  });

  it('refetches trial status when retrying an organization load error', () => {
    mockQueries({ orgError: new Error('Organization unavailable') });

    const element = renderCard();
    element?.props.onRetry?.();

    expect(seatRefetch).toHaveBeenCalledTimes(1);
    expect(orgRefetch).toHaveBeenCalledTimes(1);
    expect(trialRefetch).toHaveBeenCalledTimes(1);
  });

  it('hides the card for suppressed-trial and sales demo orgs', () => {
    mockQueries({ suppressTrialMessaging: true });
    expect(renderCard()).toBeNull();

    mockQueries({ isSalesDemo: true });
    expect(renderCard()).toBeNull();
  });

  it('hides the card for non-subscribed orgs without require_seats', () => {
    mockQueries({ trialStatus: 'trial', requireSeats: false });

    expect(renderCard()).toBeNull();
  });

  it('renders seat usage for subscribed orgs', () => {
    const element = renderCard();
    expect(element).not.toBeNull();

    const html = renderToStaticMarkup(element as React.ReactElement);
    expect(html).toContain('Seat Usage');
    expect(html).toContain('2 of 5 seats used');
  });
});

describe('ErrorCard', () => {
  it('renders a non-empty string error message directly', () => {
    const html = renderToStaticMarkup(
      React.createElement(ErrorCard, {
        title: 'Seat Usage',
        description: 'Error loading seat usage information',
        error: 'Error loading trial status',
        onRetry: () => {},
      })
    );

    expect(html).toContain('Error loading trial status');
    expect(html).not.toContain('An unexpected error occurred');
  });
});
