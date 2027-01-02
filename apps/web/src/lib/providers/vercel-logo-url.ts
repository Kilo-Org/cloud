export const VERCEL_LOGO_BASE =
  'https://7nyt0uhk7sse4zvn.public.blob.vercel-storage.com/docs-assets/static/docs/ai-gateway/logos/';

/**
 * Catalog icon sources, taken from the provider data the sync stores:
 * OpenRouter serves most icons as relative `/images/...` paths and the rest as
 * Google favicon or placeholder URLs. A catalog icon URL is untrusted
 * supply-chain input, so sources not listed here are dropped instead of being
 * rendered, and the CSP `img-src` directive allows exactly these URLs.
 */
export const CATALOG_PROVIDER_ICON_SOURCES = [
  'https://openrouter.ai',
  'https://t0.gstatic.com/faviconV2',
  'https://placehold.co/100',
] as const;

export const PROVIDER_ICON_IMG_SRC = [...CATALOG_PROVIDER_ICON_SOURCES, VERCEL_LOGO_BASE];

/** Keep the asset path and optional cache version, never arbitrary catalog URLs. */
export function isVercelLogoUrl(url: string): boolean {
  return (
    url.startsWith(VERCEL_LOGO_BASE) &&
    /^(?:[\w.-]|%20)+\.png(?:\?v=\d+)?$/.test(url.slice(VERCEL_LOGO_BASE.length))
  );
}

export function providerInitialsUrl(providerId: string): string {
  const initials = encodeURIComponent(providerId.slice(0, 2).toUpperCase());
  return `https://placehold.co/100?text=${initials}&font=roboto`;
}
