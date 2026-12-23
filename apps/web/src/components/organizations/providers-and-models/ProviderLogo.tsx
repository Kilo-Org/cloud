import { cn } from '@/lib/utils';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { Waypoints } from 'lucide-react';
import { useState } from 'react';
import { normalizeProviderIconUrl } from './providerIconUrl';
import { providerInitialsUrl } from '@/lib/providers/vercel-logo-url';
import type { ProviderRow } from './providersAndModels.types';

export function ProviderLogo({
  provider,
  className,
}: {
  provider: Pick<ProviderRow, 'providerIcon' | 'providerSlug'>;
  className: string;
}) {
  const [failedUrls, setFailedUrls] = useState<readonly string[]>([]);
  const { providerIcon: icon, providerSlug } = provider;
  if (providerSlug === VIRTUAL_PROVIDER.slug) {
    return (
      <Waypoints
        aria-hidden
        className={cn('bg-muted text-foreground shrink-0 rounded-xs p-0.5', className)}
      />
    );
  }
  const initials = providerInitialsUrl(providerSlug);
  const url =
    [normalizeProviderIconUrl(icon?.darkUrl), normalizeProviderIconUrl(icon?.url)].find(
      candidate => candidate && !failedUrls.includes(candidate)
    ) ?? initials;
  const mono = icon?.treatment === 'mono' && url !== initials;
  return (
    <img
      src={url}
      onError={url !== initials ? () => setFailedUrls(failed => [...failed, url]) : undefined}
      alt=""
      referrerPolicy="no-referrer"
      className={cn(
        'shrink-0 object-contain',
        mono ? 'brightness-0 invert' : 'rounded-xs brightness-125',
        className
      )}
    />
  );
}
