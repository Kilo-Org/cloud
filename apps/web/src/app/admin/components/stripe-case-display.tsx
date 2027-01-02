import React from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';

import { formatCents } from '@/lib/utils';
import { stripeCustomerDashboardUrl, stripePaymentDashboardUrl } from '@/lib/stripe/dashboard-urls';

type LinkedAccountRow = {
  user?: { id: string; email: string | null } | null;
  organization?: { id: string; name: string | null } | null;
};

export {
  stripeCustomerDashboardUrl as stripeCustomerUrl,
  stripeDashboardPrefix,
  stripePaymentDashboardUrl as stripePaymentUrl,
} from '@/lib/stripe/dashboard-urls';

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

function StripeExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
    >
      {children}
      <ExternalLink className="size-3 shrink-0" />
    </a>
  );
}

export function StripeIdentifiers({
  primaryId,
  primaryHref,
  stripeChargeId,
  stripePaymentIntentId,
  stripeCustomerId,
}: {
  primaryId: string;
  primaryHref?: string;
  stripeChargeId: string | null;
  stripePaymentIntentId: string | null;
  stripeCustomerId: string | null;
}) {
  return (
    <div className="flex flex-col gap-1 font-mono">
      {primaryHref ? (
        <StripeExternalLink href={primaryHref}>{primaryId}</StripeExternalLink>
      ) : (
        <span>{primaryId}</span>
      )}
      {stripeChargeId ? (
        <StripeExternalLink href={stripePaymentDashboardUrl(stripeChargeId)}>
          {stripeChargeId}
        </StripeExternalLink>
      ) : null}
      {stripePaymentIntentId ? <span>{stripePaymentIntentId}</span> : null}
      {stripeCustomerId ? (
        <StripeExternalLink href={stripeCustomerDashboardUrl(stripeCustomerId)}>
          {stripeCustomerId}
        </StripeExternalLink>
      ) : null}
    </div>
  );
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
