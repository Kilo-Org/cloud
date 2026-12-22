import { cn } from '@/lib/utils';
import { useState } from 'react';
import { normalizeProviderIconUrl } from './providerIconUrl';
import { isVercelLogoUrl, providerInitialsUrl } from '@/lib/providers/vercel-logo-url';
import type { ProviderRow } from './providersAndModels.types';

export function ProviderLogo({
  provider,
  className,
}: {
  provider: Pick<ProviderRow, 'providerIcon' | 'providerSlug'>;
  className: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const { providerIcon: icon, providerSlug } = provider;
  const standard = normalizeProviderIconUrl(icon?.url);
  if (!standard) return null;
  const preferred = normalizeProviderIconUrl(icon?.darkUrl) ?? standard;
  const fallback = isVercelLogoUrl(standard) ? providerInitialsUrl(providerSlug) : standard;
  const url = preferred === failedUrl ? fallback : preferred;
  const mono =
    icon?.treatment === 'mono' ||
    providerSlug === 'edenai' ||
    (isVercelLogoUrl(url) && providerSlug === 'quiverai');
  return (
    <img
      src={url}
      onError={url !== fallback ? () => setFailedUrl(url) : undefined}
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
