import type { LucideIcon } from 'lucide-react';
import { CheckCircle, XCircle } from 'lucide-react';
import type { KnownOrganizationSeatPurchaseSubscriptionStatus } from '@kilocode/app-shared/commerce';
import {
  getSubscriptionStatusTone,
  type SubscriptionStatusTone,
} from '@/lib/subscriptions/status-metadata';

export type SubscriptionStatus = KnownOrganizationSeatPurchaseSubscriptionStatus;

export type StatusConfig = {
  variant: 'secondary-outline' | 'destructive' | 'secondary';
  icon: LucideIcon;
  color: string;
  borderColor: string;
};

const subscriptionStatusConfig: Record<SubscriptionStatus, StatusConfig> = {
  active: {
    variant: 'secondary-outline' as const,
    icon: CheckCircle,
    color: 'text-green-600',
    borderColor: 'border-l-green-600',
  },
  canceled: {
    variant: 'destructive' as const,
    icon: XCircle,
    color: 'text-status-destructive',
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
};

const toneConfig: Record<SubscriptionStatusTone, StatusConfig> = {
  success: {
    variant: 'secondary-outline',
    icon: CheckCircle,
    color: 'text-green-600',
    borderColor: 'border-l-green-600',
  },
  info: {
    variant: 'secondary-outline',
    icon: CheckCircle,
    color: 'text-blue-600',
    borderColor: 'border-l-blue-600',
  },
  warning: {
    variant: 'secondary',
    icon: XCircle,
    color: 'text-yellow-600',
    borderColor: 'border-l-yellow-600',
  },
  danger: {
    variant: 'secondary',
    icon: XCircle,
    color: 'text-red-600',
    borderColor: 'border-l-red-400',
  },
  neutral: {
    variant: 'secondary',
    icon: XCircle,
    color: 'text-gray-600',
    borderColor: 'border-l-gray-600',
  },
};

export function getSubscriptionStatusConfig(status: string): StatusConfig {
  if (Object.hasOwn(subscriptionStatusConfig, status)) {
    return subscriptionStatusConfig[status as SubscriptionStatus];
  }
  return toneConfig[getSubscriptionStatusTone(status)];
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
