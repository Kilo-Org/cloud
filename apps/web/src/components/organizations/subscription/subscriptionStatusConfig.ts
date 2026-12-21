import type { LucideIcon } from 'lucide-react';
import { CheckCircle, XCircle } from 'lucide-react';
import type { StripeSubscriptionStatusValue } from '@kilocode/app-shared/commerce';

export type SubscriptionStatus = StripeSubscriptionStatusValue;

export type StatusConfig = {
  variant: 'secondary-outline' | 'destructive' | 'secondary';
  icon: LucideIcon;
  color: string;
  borderColor: string;
};

const subscriptionStatusConfig: Record<SubscriptionStatus, StatusConfig> = {
  trialing: {
    variant: 'secondary-outline' as const,
    icon: CheckCircle,
    color: 'text-blue-600',
    borderColor: 'border-l-blue-600',
  },
  paused: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-purple-600',
    borderColor: 'border-l-purple-600',
  },
  ended: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-gray-600',
    borderColor: 'border-l-gray-600',
  },
  active: {
    variant: 'secondary-outline' as const,
    icon: CheckCircle,
    color: 'text-green-600',
    borderColor: 'border-l-green-600',
  },
  canceled: {
    variant: 'destructive' as const,
    icon: XCircle,
    color: 'text-white-600',
    borderColor: 'border-l-red-600',
  },
  incomplete: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-yellow-600',
    borderColor: 'border-l-yellow-600',
  },
  incomplete_expired: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-yellow-600',
    borderColor: 'border-l-yellow-600',
  },
  past_due: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-red-600',
    borderColor: 'border-l-red-400',
  },
  unpaid: {
    variant: 'secondary' as const,
    icon: XCircle,
    color: 'text-red-600',
    borderColor: 'border-l-red-400',
  },
};

const neutralStatusConfig: StatusConfig = {
  variant: 'secondary',
  icon: XCircle,
  color: 'text-muted-foreground',
  borderColor: 'border-l-muted-foreground',
};

export function getSubscriptionStatusConfig(status: string): StatusConfig {
  return Object.hasOwn(subscriptionStatusConfig, status)
    ? subscriptionStatusConfig[status as SubscriptionStatus]
    : neutralStatusConfig;
}

export function formatBillingInterval(interval: string | null | undefined): string {
  if (!interval) return 'N/A';

  switch (interval.toLowerCase()) {
    case 'day':
      return 'Daily';
    case 'week':
      return 'Weekly';
    case 'month':
      return 'Monthly';
    case 'year':
      return 'Yearly';
    default:
      return interval;
  }
}
