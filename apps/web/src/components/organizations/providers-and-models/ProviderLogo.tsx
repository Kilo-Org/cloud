import { cn } from '@/lib/utils';
import { useState } from 'react';
import { normalizeProviderIconUrl, vercelProviderLogo } from './providerIconUrl';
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
  const fallback = normalizeProviderIconUrl(icon?.url);
  if (!fallback) return null;
  const vercelLogo = fallback.startsWith('https://placehold.co/')
    ? vercelProviderLogo(providerSlug)
    : undefined;
  const preferred = vercelLogo ?? normalizeProviderIconUrl(icon?.darkUrl);
  const url = preferred && preferred !== failedUrl ? preferred : fallback;
  const mono =
    icon?.treatment === 'mono' ||
    providerSlug === 'edenai' ||
    (url === vercelLogo && providerSlug === 'quiverai');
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
