import { Badge } from '@/components/ui/badge';
import {
  formatSubscriptionStatusLabel,
  getSubscriptionStatusTone,
  type SubscriptionStatusTone,
} from '@/lib/subscriptions/status-metadata';
import { cn } from '@/lib/utils';

const toneStyles: Record<SubscriptionStatusTone, string> = {
  success: 'bg-green-500/10 text-green-300 border-green-500/20',
  info: 'bg-blue-500/10 text-blue-300 border-blue-500/20',
  warning: 'bg-amber-500/10 text-amber-300 border-amber-500/20',
  danger: 'bg-red-500/10 text-red-300 border-red-500/20',
  neutral: 'bg-muted text-muted-foreground border-border',
};

export function SubscriptionStatusBadge({
  status,
  variant = 'default',
}: {
  status: string;
  variant?: 'default' | 'muted';
}) {
  const tone = getSubscriptionStatusTone(status);
  return (
    <Badge
      variant="outline"
      className={cn(
        'rounded-full px-2.5 py-1 text-[11px] font-medium',
        Object.hasOwn(toneStyles, tone)
          ? toneStyles[tone]
          : 'bg-secondary text-secondary-foreground border-transparent',
        variant === 'muted' && 'opacity-70'
      )}
    >
      {formatSubscriptionStatusLabel(status)}
    </Badge>
  );
}
