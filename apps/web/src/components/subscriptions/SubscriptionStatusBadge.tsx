import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { StripeSubscriptionStatusValue } from '@kilocode/app-shared/commerce';

// Exhaustively keyed by the canonical Stripe subscription status catalog so a
// new provider status cannot silently fall back to the neutral style.
const canonicalStatusStyles = {
  active: 'bg-green-500/10 text-green-300 border-green-500/20',
  past_due: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  canceled: 'bg-muted text-muted-foreground border-border',
  ended: 'bg-muted text-muted-foreground border-border',
  incomplete: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  incomplete_expired: 'bg-muted text-muted-foreground border-border',
  trialing: 'bg-blue-500/10 text-blue-300 border-blue-500/20',
  unpaid: 'bg-red-500/10 text-red-300 border-red-500/20',
  paused: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
} satisfies Record<StripeSubscriptionStatusValue, string>;

// Additional non-Stripe subscription lifecycle statuses used by the admin and
// billing views.
const additionalStatusStyles: Record<string, string> = {
  pending_payment: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  pending_settlement: 'bg-blue-500/10 text-blue-300 border-blue-500/20',
  suspended: 'bg-red-500/10 text-red-300 border-red-500/20',
  pending_cancellation: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  cancel_at_period_end: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  cancelled: 'bg-muted text-muted-foreground border-border',
};

const statusStyles: Record<string, string> = {
  ...canonicalStatusStyles,
  ...additionalStatusStyles,
};

function formatStatusLabel(status: string): string {
  if (status === 'pending_cancellation') return 'Cancellation Pending';
  if (status === 'cancel_at_period_end') return 'Cancellation Scheduled';
  if (status === 'pending_payment') return 'Awaiting Payment';
  return status.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

export function SubscriptionStatusBadge({
  status,
  variant = 'default',
}: {
  status: string;
  variant?: 'default' | 'muted';
}) {
  return (
    <Badge
      variant="outline"
      className={cn(
        'rounded-full px-2.5 py-1 text-[11px] font-medium',
        statusStyles[status] ?? 'bg-secondary text-secondary-foreground border-transparent',
        variant === 'muted' && 'opacity-70'
      )}
    >
      {formatStatusLabel(status)}
    </Badge>
  );
}
