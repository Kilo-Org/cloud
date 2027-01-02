import * as z from 'zod';

export const TOPUP_AMOUNT_QUERY_STRING_KEY = 'topup-amount-usd';
export const TOPUP_TRANSACTION_QUERY_STRING_KEY = 'topup-transaction-id';
export const TOPUP_STATUS_QUERY_STRING_KEY = 'topup-status';
export const TOPUP_STATUS_PENDING = 'pending';
export const TOPUP_CANCELED_QUERY_STRING_KEY = 'topup-canceled';
// Default daily usage limit for members when accepting invitations
export const DEFAULT_MEMBER_DAILY_LIMIT_USD = 25.0;
export const MAX_DAILY_LIMIT_USD = 2000;
export const MAX_MONTHLY_LIMIT_USD = 100_000;
export const STRIPE_SUB_QUERY_STRING_KEY = 'subscription_session_id';

export const MIN_ORGANIZATION_SEATS = 1;
export const MAX_ORGANIZATION_SEATS = 100;
export const MAX_ORGANIZATION_SEATS_MESSAGE = `If you want to create more than ${MAX_ORGANIZATION_SEATS} seats please contact our enterprise support team.`;

export const SubscriptionsSeatQuantitySchema = z
  .number()
  .int('Quantity must be a whole number')
  .min(MIN_ORGANIZATION_SEATS)
  .max(MAX_ORGANIZATION_SEATS, MAX_ORGANIZATION_SEATS_MESSAGE);

export function clampOrganizationSeatCount(count: number): number {
  return Math.min(MAX_ORGANIZATION_SEATS, Math.max(MIN_ORGANIZATION_SEATS, count));
}

import type {
  BillingCycle,
  OrganizationPlan,
} from '@kilocode/web-shared/lib/organizations/organization-types';

// Per-seat monthly rate indexed by plan and billing cycle
export const SEAT_PRICING = {
  teams: { monthly: 18, annual: 15 },
  enterprise: { monthly: 72, annual: 60 },
} as const;

export function seatPrice(plan: OrganizationPlan, cycle: BillingCycle): number {
  return SEAT_PRICING[plan][cycle];
}

export function annualTotal(plan: OrganizationPlan): number {
  return SEAT_PRICING[plan].annual * 12;
}

export function annualDiscountPercent(plan: OrganizationPlan): number {
  const { monthly, annual } = SEAT_PRICING[plan];
  return Math.round(((monthly - annual) / monthly) * 100);
}

// Legacy aliases — prefer seatPrice(plan, cycle) in new code
export const TEAM_SEAT_PRICE_MONTHLY_BILLED_MONTHLY_USD = SEAT_PRICING.teams.monthly;
export const TEAM_SEAT_PRICE_MONTHLY_BILLED_ANNUALLY_USD = SEAT_PRICING.teams.annual;
export const TEAM_SEAT_PRICE_YEARLY_BILLED_ANNUALLY_USD = SEAT_PRICING.teams.annual * 12;
export const ENTERPRISE_SEAT_PRICE_MONTHLY_BILLED_MONTHLY_USD = SEAT_PRICING.enterprise.monthly;
export const ENTERPRISE_SEAT_PRICE_MONTHLY_BILLED_ANNUALLY_USD = SEAT_PRICING.enterprise.annual;
export const ENTERPRISE_SEAT_PRICE_YEARLY_BILLED_ANNUALLY_USD = SEAT_PRICING.enterprise.annual * 12;
export const TEAM_SEAT_PRICE_MONTHLY_USD = SEAT_PRICING.teams.annual;
export const ENTERPRISE_SEAT_PRICE_MONTHLY_USD = SEAT_PRICING.enterprise.annual;
