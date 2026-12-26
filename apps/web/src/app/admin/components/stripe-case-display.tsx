import React from 'react';
import Link from 'next/link';

import { formatCents } from '@/lib/utils';

type LinkedAccountRow = {
  user?: { id: string; email: string | null } | null;
  organization?: { id: string; name: string | null } | null;
};

export function stripeDashboardPrefix(): string {
  return process.env.NODE_ENV === 'development' ? 'test/' : '';
}

export function stripePaymentUrl(chargeId: string): string {
  return `https://dashboard.stripe.com/${stripeDashboardPrefix()}payments/${chargeId}`;
}

export function stripeCustomerUrl(customerId: string): string {
  return `https://dashboard.stripe.com/${stripeDashboardPrefix()}customers/${customerId}`;
}

export function renderLinkedAccount(row: LinkedAccountRow) {
  if (row.user) {
    return (
      <Link
        className="text-blue-400 hover:text-blue-300"
        href={`/admin/users/${encodeURIComponent(row.user.id)}`}
      >
        {row.user.email}
      </Link>
    );
  }

  if (row.organization) {
    return (
      <Link
        className="text-blue-400 hover:text-blue-300"
        href={`/admin/organizations/${encodeURIComponent(row.organization.id)}`}
      >
        {row.organization.name}
      </Link>
    );
  }

  return <span className="text-muted-foreground">No owner linked</span>;
}

export function formatStatus(status: string): string {
  return status.replaceAll('_', ' ').replace(/^./, value => value.toUpperCase());
}

export function formatTimestamp(value: string | null): string {
  if (!value) return 'Not available';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not available' : date.toLocaleString();
}

export function formatAmount(amountMinorUnits: number | null, currency: string | null): string {
  if (amountMinorUnits === null || !currency) return 'Not available';
  return formatCents(amountMinorUnits, currency);
}
