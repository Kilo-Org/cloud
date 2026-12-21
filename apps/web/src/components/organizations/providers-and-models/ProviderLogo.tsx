import { cn } from '@/lib/utils';
import { normalizeProviderIconUrl } from './providerIconUrl';
import type { ProviderRow } from './providersAndModels.types';

export function ProviderLogo({
  icon,
  className,
}: {
  icon: ProviderRow['providerIcon'];
  className: string;
}) {
  const url = normalizeProviderIconUrl(icon?.url);
  if (!url) return null;
  return (
    <img
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      className={cn(
        'shrink-0 object-contain',
        icon?.treatment === 'mono'
          ? 'brightness-0 invert'
          : 'ring-foreground/15 rounded-xs ring-1 brightness-125',
        className
      )}
    />
  );
}
