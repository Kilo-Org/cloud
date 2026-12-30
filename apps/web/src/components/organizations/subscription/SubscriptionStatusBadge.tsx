import { Badge } from '@/components/ui/badge';
import { formatSubscriptionStatusLabel } from '@/lib/subscriptions/status-metadata';
import { getSubscriptionStatusConfig } from './subscriptionStatusConfig';

export function SubscriptionStatusBadge({ status }: { status: string }) {
  const config = getSubscriptionStatusConfig(status);
  const Icon = config.icon;

  return (
    <Badge variant={config.variant} className="flex items-center gap-1">
      <Icon className={`h-3 w-3 ${config.color}`} />
      {formatSubscriptionStatusLabel(status)}
    </Badge>
  );
}
