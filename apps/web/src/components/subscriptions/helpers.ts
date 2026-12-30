import { formatDollars, formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import {
  getCodingPlanBillingDate as getSharedCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getKiloPassTierDisplayName,
  isCodingPlanTerminal,
  isKiloPassSubscriptionEndedStatus,
  isTerminalOrganizationSeatPurchaseStatus,
  type CodingPlanBillingDateKind,
} from '@kilocode/app-shared/commerce';
import { getMonthlyPriceUsd } from '@kilocode/web-shared/lib/kilo-pass/bonus';
import { KiloPassCadence, type KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { formatKiloClawPlanPrice } from '@/app/(app)/claw/components/billing/billing-types';
import { isMonthlyCodingPlan } from '@/lib/coding-plans/pricing';

export function isKiloPassTerminal(status: string): boolean {
  return isKiloPassSubscriptionEndedStatus(status);
}

export function isKiloclawTerminal(status: string): boolean {
  return status === 'canceled';
}

export { getCodingPlanDisplayStatus, isCodingPlanTerminal };

export function getCodingPlanUsageEligibleIds(
  subscriptions: readonly { id: string; status: string; canQueryUsage: boolean }[],
  showTerminal = false
): string[] {
  return Array.from(
    new Set(
      subscriptions
        .filter(
          subscription =>
            (!isCodingPlanTerminal(subscription.status) || showTerminal) &&
            subscription.canQueryUsage
        )
        .map(subscription => subscription.id)
    )
  ).sort();
}

const CODING_PLAN_BILLING_DATE_LABELS = {
  ended: 'Ended at',
  grace: 'Grace expires',
  'access-ends': 'Access ends',
  renews: 'Renews at',
} satisfies Record<CodingPlanBillingDateKind, string>;

export function getCodingPlanBillingDate(params: {
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string;
  creditRenewalAt: string;
  paymentGraceExpiresAt: string | null;
  canceledAt: string | null;
}): { kind: CodingPlanBillingDateKind; label: string; date: string } {
  const { kind, date } = getSharedCodingPlanBillingDate(params);
  return { kind, label: CODING_PLAN_BILLING_DATE_LABELS[kind], date };
}

export function getCodingPlanPriceParts(
  costKiloCredits: number,
  billingPeriodDays: number,
  planId?: string
): { amount: string; cadenceLabel: string } {
  const amount = costKiloCredits.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: Number.isInteger(costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });

  return {
    amount,
    cadenceLabel: isMonthlyCodingPlan(planId) ? '/month' : `/ ${billingPeriodDays} days`,
  };
}

export function formatCodingPlanPrice(
  costKiloCredits: number,
  billingPeriodDays: number,
  planId?: string
): string {
  const { amount, cadenceLabel } = getCodingPlanPriceParts(
    costKiloCredits,
    billingPeriodDays,
    planId
  );

  return `${amount} ${cadenceLabel}`;
}

export function formatCodingPlanBillingAmount(amountMicrodollars: number): string {
  const amount = Math.abs(amountMicrodollars) / 1_000_000;
  return amount.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function isKiloclawPendingSettlement(params: { activationState?: string | null }): boolean {
  return params.activationState === 'pending_settlement';
}

export function getKiloclawDisplayStatus(params: {
  status: string;
  activationState?: string | null;
}): string {
  return isKiloclawPendingSettlement(params) ? 'pending_settlement' : params.status;
}

export function getKiloclawStatusNote(params: { activationState?: string | null }): string | null {
  if (isKiloclawPendingSettlement(params)) {
    return 'Payment processing. Hosting activates after invoice settlement.';
  }

  return null;
}

export function isSeatsTerminal(status: string): boolean {
  return isTerminalOrganizationSeatPurchaseStatus(status);
}

export function isWarningStatus(status: string): boolean {
  return status === 'past_due' || status === 'unpaid' || status === 'suspended';
}

export function isInfoStatus(status: string): boolean {
  return status === 'trialing';
}

export function getKiloPassPriceParts(tier: KiloPassTier, cadence: KiloPassCadence) {
  const monthlyPrice = getMonthlyPriceUsd(tier);
  const isYearly = cadence === KiloPassCadence.Yearly;
  return {
    amount: formatDollars(isYearly ? monthlyPrice * 12 : monthlyPrice),
    cadenceLabel: isYearly ? '/year' : '/month',
  };
}

export function formatKiloPassPrice(tier: KiloPassTier, cadence: KiloPassCadence): string {
  const { amount, cadenceLabel } = getKiloPassPriceParts(tier, cadence);
  return `${amount}${cadenceLabel}`;
}

export function formatKiloPassTierLabel(tier: KiloPassTier): string {
  return getKiloPassTierDisplayName(tier);
}

export function formatKiloPassCadenceLabel(cadence: KiloPassCadence): 'Monthly' | 'Yearly' {
  return cadence === KiloPassCadence.Yearly ? 'Yearly' : 'Monthly';
}

export function formatMonthCountLabel(months: number): string {
  return `${months} month${months === 1 ? '' : 's'}`;
}

export function formatKiloclawPrice(
  input:
    | string
    | {
        plan: string;
        priceVersion?: string;
        renewalCostMicrodollars?: number | null;
      }
): string {
  const plan = typeof input === 'string' ? input : input.plan;
  if (plan === 'trial') {
    return 'Free trial';
  }
  if (plan !== 'commit' && plan !== 'standard') {
    return '—';
  }

  return formatKiloClawPlanPrice({
    plan,
    priceVersion: typeof input === 'string' ? undefined : input.priceVersion,
    costMicrodollars: typeof input === 'string' ? undefined : input.renewalCostMicrodollars,
  });
}

export function formatDateLabel(date: string | null, fallback: string = '—'): string {
  return date ? formatIsoDateString_UsaDateOnlyFormat(date) : fallback;
}

export function formatLocalDateTimeLabel(date: string | null, fallback: string = '—'): string {
  return date
    ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : fallback;
}

export function formatCodingPlanBillingDate(params: {
  status: string;
  date: string | null;
}): string {
  return params.status === 'past_due'
    ? formatLocalDateTimeLabel(params.date)
    : formatDateLabel(params.date);
}

export function formatPaymentSummary(params: {
  paymentSource: string | null;
  hasStripeFunding?: boolean;
}): string {
  if (params.hasStripeFunding) {
    return 'Stripe';
  }
  if (params.paymentSource === 'credits') {
    return 'Credits';
  }
  return '—';
}
