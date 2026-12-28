import { formatDistanceToNow } from 'date-fns';
import type { PaymentMethodStatus } from '@/types/admin';

/**
 * Converts microdollars to formatted currency string with exactly 2 decimal places
 */
export function formatMicrodollars(microdollars: number, fractionDigits: number = 2): string {
  const dollars = microdollars / 1_000_000;
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(dollars);
}

const benchmarkCurrency = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export function formatMicrodollarsAdaptive(microdollars: number): string {
  return benchmarkCurrency.format(microdollars / 1_000_000);
}

/**
 * Formats a date to relative time (e.g., "2 days ago")
 */
export function formatRelativeTime(date: Date | string): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;
  return formatDistanceToNow(dateObj, { addSuffix: true });
}

/**
 * Formats a date to a readable string
 */
export function formatDate(date: Date | string): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dateObj);
}

/**
 * Formats a date as a date-only string (no time component).
 */
export function formatDateOnly(date: Date | string): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(dateObj);
}

export const PAYMENT_METHOD_BADGE_VARIANTS: Record<
  PaymentMethodStatus,
  'default' | 'secondary' | 'outline'
> = {
  'stytch welcome credits': 'outline',
  'has hold': 'default',
  none: 'outline',
  'eligible for hold': 'default',
  'prev. eligible': 'secondary',
  'all deleted': 'outline',
  'has ineligible': 'outline',
};

export const PAYMENT_METHOD_STATUS_DESCRIPTIONS: Record<PaymentMethodStatus, string> = {
  'stytch welcome credits': 'User has received all free welcome credits from Stytch approval',
  'has hold': 'User has a novel payment method with a successful hold',
  none: 'User has no payment methods on file',
  'eligible for hold':
    'User has a payment method eligible for free tier credits, but has no hold yet',
  'prev. eligible': 'User previously had a free-tier eligible payment method but removed it',
  'all deleted': 'User had payment methods but all have been removed; none were free-tier eligible',
  'has ineligible':
    'User has active payment methods, but none eligible for free credits (that requires a not-seen-before payment method and successful hold)',
};

export function getPaymentMethodBadgeVariant(
  status?: PaymentMethodStatus
): 'default' | 'secondary' | 'outline' {
  if (!status || !Object.hasOwn(PAYMENT_METHOD_BADGE_VARIANTS, status)) {
    return 'outline';
  }
  return PAYMENT_METHOD_BADGE_VARIANTS[status];
}

export function getPaymentMethodStatusDescription(status?: PaymentMethodStatus): string | null {
  if (!status || !Object.hasOwn(PAYMENT_METHOD_STATUS_DESCRIPTIONS, status)) {
    return null;
  }
  return PAYMENT_METHOD_STATUS_DESCRIPTIONS[status];
}
