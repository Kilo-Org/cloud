import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCClientError } from '@trpc/client';
import {
  useOrganizationSeatUsage,
  useOrganizationTrial,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import type { OrganizationTrialDisplayStatus } from '@kilocode/web-shared/lib/organizations/trial-utils';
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

type OrgQueryResult = ReturnType<typeof useOrganizationWithMembers>;
type SeatQueryResult = ReturnType<typeof useOrganizationSeatUsage>;
type TrialQueryResult = ReturnType<typeof useOrganizationTrial>;

const org = {
  id: 'org_123',
  name: 'Acme Inc',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  microdollars_used: 0,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
  stripe_customer_id: null,
  auto_top_up_enabled: false,
  settings: {
    suppress_trial_messaging: false,
    is_sales_demo: false,
  },
  seat_count: 5,
  require_seats: true,
  created_by_kilo_user_id: null,
  deleted_at: null,
  sso_domains: [],
  parent_organization_id: null,
  plan: 'teams',
  free_trial_end_at: null,
  company_domain: null,
  callerRole: 'owner',
  members: [],
  childOrganizations: [],
  effectiveSsoPolicy: { required: false, source: null, domains: [], configurationError: false },
} satisfies NonNullable<OrgQueryResult['data']>;

function trialData(status: OrganizationTrialDisplayStatus) {
  return {
    status,
    daysRemaining: 0,
    trialEndsAt: '2026-01-01T00:00:00.000Z',
    plan: 'teams',
    isParentManaged: false,
    checkoutOrganization: null,
  } satisfies NonNullable<TrialQueryResult['data']>;
}

function mockQueries(overrides?: {
  orgLoading?: boolean;
  orgMissing?: boolean;
  orgError?: Error | null;
  seatError?: Error | null;
  trialError?: Error | null;
  trialStatus?: OrganizationTrialDisplayStatus;
  requireSeats?: boolean;
  suppressTrialMessaging?: boolean;
  isSalesDemo?: boolean;
}) {
  orgQuery.mockReturnValue({
    data: overrides?.orgMissing
      ? undefined
      : {
          ...org,
          require_seats: overrides?.requireSeats ?? org.require_seats,
          settings: {
            ...org.settings,
            suppress_trial_messaging: overrides?.suppressTrialMessaging ?? false,
            is_sales_demo: overrides?.isSalesDemo ?? false,
          },
        },
    isLoading: overrides?.orgLoading ?? false,
    error: overrides?.orgError ? TRPCClientError.from(overrides.orgError) : null,
    refetch: orgRefetch,
  } satisfies Pick<
    OrgQueryResult,
    'data' | 'isLoading' | 'error' | 'refetch'
  > as unknown as OrgQueryResult);
  seatQuery.mockReturnValue({
    data: { usedSeats: 2, totalSeats: 5 },
    isLoading: false,
    error: overrides?.seatError ? TRPCClientError.from(overrides.seatError) : null,
    refetch: seatRefetch,
  } satisfies Pick<
    SeatQueryResult,
    'data' | 'isLoading' | 'error' | 'refetch'
  > as unknown as SeatQueryResult);
  trialQuery.mockReturnValue({
    data: overrides?.trialError ? undefined : trialData(overrides?.trialStatus ?? 'subscribed'),
    isLoading: false,
    isError: Boolean(overrides?.trialError),
    error: overrides?.trialError ? TRPCClientError.from(overrides.trialError) : null,
    refetch: trialRefetch,
  } satisfies Pick<
    TrialQueryResult,
    'data' | 'isLoading' | 'isError' | 'error' | 'refetch'
  > as unknown as TrialQueryResult);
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

    const html = renderToStaticMarkup(element);
    expect(html).toContain('Trial status unavailable');
    expect(html).not.toContain('An unexpected error occurred');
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
    const html = renderToStaticMarkup(element as React.ReactElement);
    expect(html).toContain('Seats unavailable');
    expect(html).not.toContain('An unexpected error occurred');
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
    mockQueries({ trialStatus: 'trial_active', requireSeats: false });

    expect(renderCard()).toBeNull();
  });

  it('renders seat usage for subscribed orgs', () => {
    const element = renderCard();
    expect(element).not.toBeNull();

    const html = renderToStaticMarkup(element as React.ReactElement);
    expect(html).toContain('Seat Usage');
    expect(html).toContain('2 of 5 seats used');
  });

  it('disables trial and seat usage queries while the organization is loading', () => {
    mockQueries({ orgLoading: true });

    expect(renderCard()).toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('disables trial and seat usage queries when the organization query errors', () => {
    mockQueries({ orgError: new Error('Organization unavailable') });

    const element = renderCard();
    expect(element).not.toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('disables trial and seat usage queries when the organization is missing', () => {
    mockQueries({ orgMissing: true });

    expect(renderCard()).toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('disables trial and seat usage queries for suppressed-trial and sales demo orgs', () => {
    mockQueries({ suppressTrialMessaging: true });
    expect(renderCard()).toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });

    jest.clearAllMocks();
    mockQueries({ isSalesDemo: true });
    expect(renderCard()).toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('enables both queries in parallel for visible orgs with require_seats', () => {
    mockQueries({ requireSeats: true });

    const element = renderCard();
    expect(element).not.toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: true });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: true });
  });

  it('disables seat usage for non-subscribed orgs without require_seats and ignores stale errors', () => {
    mockQueries({
      trialStatus: 'trial_active',
      requireSeats: false,
      seatError: new Error('Stale seat error'),
    });

    expect(renderCard()).toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: true });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('enables seat usage for subscribed orgs without require_seats', () => {
    mockQueries({ trialStatus: 'subscribed', requireSeats: false });

    const element = renderCard();
    expect(element).not.toBeNull();
    expect(trialQuery).toHaveBeenCalledWith('org_123', { enabled: true });
    expect(seatQuery).toHaveBeenCalledWith('org_123', { enabled: true });

    const html = renderToStaticMarkup(element as React.ReactElement);
    expect(html).toContain('2 of 5 seats used');
  });
});
